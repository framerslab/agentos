/**
 * @module voice-pipeline/providers/OpenAIRealtimeTranscriptionSTT
 *
 * Streaming speech-to-text adapter for OpenAI's Realtime API in its
 * transcription mode. Implements the {@link IStreamingSTT} /
 * {@link StreamingSTTSession} interfaces required by
 * {@link VoicePipelineOrchestrator}, and {@link HealthyProvider} for
 * {@link StreamingSTTChain}.
 *
 * ## OpenAI Realtime transcription protocol
 *
 * - **Endpoint:** `wss://api.openai.com/v1/realtime?intent=transcription`; the
 *   model is named in the session update, not in the URL
 * - **Authentication:** `Authorization: Bearer <apiKey>` on the upgrade, and
 *   optionally `OpenAI-Safety-Identifier: <stable end-user id>`
 * - **Configuration:** one `session.update` with `session.type: 'transcription'`,
 *   `audio/pcm` at 24 kHz, the model and the turn detection; the server
 *   confirms it with `session.updated`
 * - **Inbound (client → OpenAI):** `input_audio_buffer.append` with base64
 *   PCM16; `input_audio_buffer.commit` ends a turn when turn detection is off
 * - **Outbound (OpenAI → client):** `input_audio_buffer.speech_started`,
 *   `speech_stopped` and `committed`, then
 *   `conversation.item.input_audio_transcription.delta` and `.completed` (or
 *   `.failed`) for each item, keyed by `item_id`
 *
 * ## Event mapping
 *
 * - `...transcription.delta` → `'transcript'` with `isFinal: false`, carrying
 *   the item's text so far and its `itemId`
 * - `...transcription.completed` → `'transcript'` with `isFinal: true`
 * - `speech_started` / `speech_stopped` → `'speech_start'` / `'speech_end'`,
 *   each with `{ itemId }` (an `SttSpeechEdge`) naming the item the server gave
 * - a server `error` the session survives, or a failed item → `'warning'`
 *   (a {@link VoicePipelineError})
 * - a failure the session cannot recover from → `'error'`, then `'close'`
 * - the audio of each connection → `'usage'` (an `SttMeasuredUsageEvent`, a
 *   {@link StreamingSTTUsageEvent} with the connection's identity)
 *
 * ## Connection accounting
 *
 * Every connection, the first, a reconnect's and a rollover's, gets its own
 * UUID `connectionId` and awaits `StreamingSTTConfig.connectionHooks.authorize`
 * before its socket is constructed; a refusal is a
 * {@link SttConnectionAuthorizationError}, which is never retried as an outage.
 * A connection that never joins the session reports a final zero through
 * `connectionHooks.usage` alone.
 *
 * ## Long sessions
 *
 * OpenAI ends a Realtime session after 60 minutes. A session moves to a new
 * connection before that, with an overlap, and emits an utterance both
 * connections transcribed once: see {@link OpenAIRealtimeTranscriptionRollover}.
 *
 * @see https://developers.openai.com/api/docs/guides/realtime-transcription
 */

import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { attachStreamingSocket, discardStreamingSocket, type StreamingSocketFactory } from './streamingSocket.js';
import { readUpgradeRefusal, sessionRefusal } from './openAIRealtimeRefusal.js';
import { OpenAIKeyPool, type OpenAIKeyPoolOptions } from '../../../core/providers/OpenAIKeyPool.js';
import type {
  IStreamingSTT,
  StreamingSTTSession,
  StreamingSTTConfig,
  AudioFrame,
  SttSpeechEdge,
  TranscriptEvent,
} from '../types.js';
import {
  defaultCapabilities,
  type HealthyProvider,
  type HealthCheckResult,
  type ProviderCapabilities,
} from '../HealthyProvider.js';
import { VoicePipelineError } from '../VoicePipelineError.js';
import { StreamResampler } from './StreamResampler.js';
import { SttConnectionMeter } from './SttConnectionMeter.js';
import { SttConnectionAuthorizationError } from '../SttConnectionAuthorizationError.js';
import { createContentSafeConsole } from '../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('voice');

// ---------------------------------------------------------------------------
// Protocol constants and defaults
// ---------------------------------------------------------------------------

/** OpenAI's Realtime WebSocket endpoint, without query parameters. */
const DEFAULT_BASE_URL = 'wss://api.openai.com/v1/realtime';

/** Sample rate of the `audio/pcm` input format the session update declares. */
const REALTIME_SAMPLE_RATE = 24_000;

/** Transcription model used when the config names none. */
const DEFAULT_MODEL = 'gpt-4o-mini-transcribe';

/** Models that take no server turn detection: the client commits each turn. */
const CLIENT_COMMIT_MODELS = ['gpt-live-transcribe', 'gpt-realtime-whisper'];

/** Models that take a `languages` list instead of a single `language`. */
const LANGUAGE_LIST_MODELS = ['gpt-live-transcribe', 'gpt-transcribe'];

const MINUTE_MS = 60_000;

/** Wait before the first reconnect after a drop; later ones wait `retryIntervalMs`. */
const FIRST_RETRY_DELAY_MS = 100;

/** GETs the models endpoint beside the sessions' URL with the key: reachable, and the key accepted. */
async function defaultOpenAIProbe(apiKey: string, inspectFailure: boolean, baseUrl?: string) {
  const start = Date.now();
  const res = await fetch(buildModelsUrl(baseUrl), {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(1000),
  });
  return {
    ok: res.ok,
    status: res.status,
    latencyMs: Date.now() - start,
    ...(!res.ok && inspectFailure ? {
      body: await res.text().catch(() => ''),
      retryAfter: res.headers.get('retry-after'),
    } : {}),
  };
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Server turn detection for a transcription session: OpenAI's voice activity
 * detector decides where each utterance ends and commits it.
 */
export interface OpenAIRealtimeTurnDetection {
  /** Activation threshold in [0, 1]; a higher value needs louder speech. @defaultValue 0.5 */
  threshold?: number;
  /** Audio kept before detected speech, in milliseconds. @defaultValue 600 */
  prefixPaddingMs?: number;
  /** Silence that ends an utterance, in milliseconds. @defaultValue 350 */
  silenceDurationMs?: number;
}

/** What {@link OpenAIRealtimeTranscriptionRollover.approve} is asked about. */
export interface OpenAIRealtimeRolloverRequest {
  /** Index the new connection gets when it opens (see `StreamingSTTUsageEvent.connectionIndex`). */
  connectionIndex: number;
  /**
   * What started the rollover: an end of speech after `afterMs`, the first
   * `flush()` after `afterMs` (client commits), or the deadline.
   */
  reason: 'speech_stopped' | 'flush' | 'deadline';
}

/**
 * When and how a session moves to a new connection before OpenAI's session
 * limit (60 minutes for a Realtime session). Ages are counted from the moment
 * a connection's session update was confirmed.
 *
 * With server turn detection, a connection older than `afterMs` opens the
 * next one at its first end of speech, or at `deadlineMs` whatever is being
 * said. Both connections receive the same audio for at least `overlapMs`; the
 * old one keeps receiving audio until it is between utterances (or until
 * `hardStopMs`, when its buffer is committed), finishes the items it holds and
 * closes. An utterance both connections transcribed is emitted once: from the
 * old connection, or from the new one when the old connection's transcription
 * of it fails, comes back empty or never arrives. The new connection's interim
 * text for utterances that began while the old one was open is not emitted.
 * With client commits (`turnDetection: null`) the switch happens at the first
 * `flush()` after `afterMs`, or with a commit at `deadlineMs`, and the
 * connections do not overlap.
 */
export interface OpenAIRealtimeTranscriptionRollover {
  /** Connection age after which the first end of speech opens the next connection. @defaultValue 3_300_000 (55 minutes) */
  afterMs?: number;
  /** Connection age at which the next connection opens whatever is being said. @defaultValue 3_480_000 (58 minutes) */
  deadlineMs?: number;
  /** Least time both connections receive the same audio. @defaultValue 3_000 */
  overlapMs?: number;
  /**
   * Connection age at which an old connection still in speech is committed
   * and drained, and at which a connection whose rollover was refused, or
   * has not opened its next connection yet, ends the session. Keep it under
   * the provider's 60-minute limit.
   * @defaultValue 3_570_000 (59.5 minutes)
   */
  hardStopMs?: number;
  /** Slack, in milliseconds, when matching an utterance of the new connection to one of the old. @defaultValue 500 */
  matchToleranceMs?: number;
  /**
   * Called before a rollover opens the next connection. Resolve `false`, or
   * throw, to refuse it: the session keeps its current connection until
   * `hardStopMs`, finishes the items it holds, and ends with `'error'`, then
   * `'close'`, as a stop nobody asked for: a chain with failover moves to the
   * next provider, and a session with no chain fails. An answer that has
   * not come by `hardStopMs` counts as a refusal, and a later one opens
   * nothing. It is a policy check beside the funding: a host that pays for
   * audio per connection reserves each one, rollovers included, through
   * `StreamingSTTConfig.connectionHooks.authorize`, keyed by the connection's
   * `connectionId` rather than this numeric index.
   */
  approve?: (request: OpenAIRealtimeRolloverRequest) => boolean | Promise<boolean>;
}

/**
 * Configuration for the {@link OpenAIRealtimeTranscriptionSTT} provider.
 *
 * Per-session overrides go in `StreamingSTTConfig.providerOptions`:
 * `safetyIdentifier` (string) and `prompt` (string).
 */
export interface OpenAIRealtimeTranscriptionSTTConfig {
  /** Optional connecting socket factory. It supplies its own upgrade authentication. */
  socketFactory?: StreamingSocketFactory;
  /** OpenAI API key, or comma-separated keys selected per connection. Sent as a Bearer token on the upgrade. */
  apiKey: string;
  /** Selection strategy for a comma-separated key list. */
  keyPool?: OpenAIKeyPoolOptions;

  /**
   * Realtime API WebSocket URL, without query parameters. A host other than
   * `api.openai.com` (an OpenAI-compatible gateway) also gets the model as a
   * `model` query parameter. The default health probe reads the models
   * endpoint beside it: the same URL over HTTP(S), with a trailing `/realtime`
   * replaced by `/models`.
   * @defaultValue 'wss://api.openai.com/v1/realtime'
   */
  baseUrl?: string;

  /** Transcription model. @defaultValue 'gpt-4o-mini-transcribe' */
  model?: string;

  /**
   * Server turn detection, or `null` for none: the caller then ends each turn
   * with `flush()`, which commits the buffer. Defaults to server turn
   * detection with 600 ms of padding and 350 ms of silence (the LiveKit plugin's
   * values; OpenAI's own defaults are 300 ms and 500 ms), and to `null` for `gpt-live-transcribe`
   * and `gpt-realtime-whisper`, which accept no server turn detection.
   */
  turnDetection?: OpenAIRealtimeTurnDetection | null;

  /** Context for the transcription model, such as vocabulary or the setting. */
  prompt?: string;

  /**
   * Stable, privacy-preserving identifier of the end user (for example a hash
   * of an account id), sent as the `OpenAI-Safety-Identifier` header.
   */
  safetyIdentifier?: string;

  /** Time a connection has to open and confirm its session update. @defaultValue 10_000 */
  connectTimeoutMs?: number;

  /**
   * Reconnects allowed after consecutive failures before the session ends
   * with an `'error'`. The count resets after every final transcript and when
   * a dropped connection had stayed open longer than `connectTimeoutMs`.
   * @defaultValue 3
   */
  maxRetries?: number;

  /** Wait before each reconnect after the first, which waits 100 ms. @defaultValue 2_000 */
  retryIntervalMs?: number;

  /** Audio held while no connection can take it (a reconnect), in milliseconds; older audio is dropped first. @defaultValue 10_000 */
  maxBufferedMs?: number;

  /** Longest wait for the finals of committed items in `flush()` and when a connection closes. @defaultValue 5_000 */
  finalTimeoutMs?: number;

  /** Interval of `'usage'` reports for open connections; `0` reports each connection once, when it closes. @defaultValue 0 */
  usageIntervalMs?: number;

  /** Rollover settings, or `false` to keep a single connection. */
  rollover?: OpenAIRealtimeTranscriptionRollover | false;

  /** Chain priority. Lower values are tried first. @default 15 */
  priority?: number;

  /** Optional capability overrides. Merged into defaultCapabilities(). */
  capabilities?: Partial<ProviderCapabilities>;

  /**
   * Health probe, injectable for tests. Defaults to a GET of the models
   * endpoint on the host `baseUrl` names (`https://api.openai.com/v1/models`
   * when it is unset), with the key as a Bearer token.
   */
  healthProbe?: (apiKey: string) => Promise<{ ok: boolean; status: number; latencyMs: number }>;
}

/** Settings of one session, resolved from the provider config and the session config. */
interface SessionSettings {
  providerId: string;
  model: string;
  url: string;
  headers: Record<string, string>;
  socketFactory?: StreamingSocketFactory;
  sessionUpdate: Record<string, unknown>;
  clientCommits: boolean;
  /** Audio OpenAI keeps before detected speech; a speech start lies this much before the onset. */
  prefixPaddingMs: number;
  language: string | undefined;
  interimResults: boolean;
  connectTimeoutMs: number;
  maxRetries: number;
  retryIntervalMs: number;
  maxBufferedMs: number;
  finalTimeoutMs: number;
  usageIntervalMs: number;
  connectionHooks: StreamingSTTConfig['connectionHooks'];
  rollover: ResolvedRollover | null;
}

interface ResolvedRollover {
  afterMs: number;
  deadlineMs: number;
  overlapMs: number;
  hardStopMs: number;
  matchToleranceMs: number;
  approve?: OpenAIRealtimeTranscriptionRollover['approve'];
}

// ---------------------------------------------------------------------------
// Wire helpers
// ---------------------------------------------------------------------------

function takesClientCommits(model: string): boolean {
  return CLIENT_COMMIT_MODELS.some((name) => model.startsWith(name));
}

function takesLanguageList(model: string): boolean {
  return LANGUAGE_LIST_MODELS.some((name) => model.startsWith(name));
}

/**
 * Maps a BCP-47 tag to the ISO 639-1 code OpenAI takes (`'en-US'` → `'en'`),
 * keeping the regional Chinese codes OpenAI accepts (`'zh-tw'`).
 */
function toTranscriptionLanguage(language: string | undefined): string | undefined {
  const tag = language?.trim().toLowerCase();
  if (!tag) return undefined;
  if (tag.startsWith('zh-')) return tag;
  return tag.split('-')[0];
}

/** The transcription-intent URL: `?intent=transcription`, plus `model` for a host other than OpenAI's. */
function buildTranscriptionUrl(baseUrl: string | undefined, model: string): string {
  const url = new URL(baseUrl ?? DEFAULT_BASE_URL);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  url.searchParams.set('intent', 'transcription');
  if (url.hostname !== 'api.openai.com') url.searchParams.set('model', model);
  return url.toString();
}

/**
 * The models endpoint the default health probe reads, on the host the
 * sessions use: the base URL over HTTP(S), without a trailing `/realtime`
 * segment, plus `/models`. `wss://api.openai.com/v1/realtime` gives
 * `https://api.openai.com/v1/models`.
 */
function buildModelsUrl(baseUrl: string | undefined): string {
  const url = new URL(baseUrl ?? DEFAULT_BASE_URL);
  if (url.protocol === 'wss:') url.protocol = 'https:';
  if (url.protocol === 'ws:') url.protocol = 'http:';
  let path = url.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  if (path.endsWith('/realtime')) path = path.slice(0, -'/realtime'.length);
  url.pathname = `${path}/models`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** The `session.update` that makes a connection a transcription session. */
function buildSessionUpdate(options: {
  model: string;
  language: string | undefined;
  prompt: string | undefined;
  turnDetection: OpenAIRealtimeTurnDetection | null;
}): Record<string, unknown> {
  const transcription: Record<string, unknown> = { model: options.model };
  if (options.prompt !== undefined) transcription.prompt = options.prompt;
  if (options.language) {
    if (takesLanguageList(options.model)) transcription.languages = [options.language];
    else transcription.language = options.language;
  }
  const turnDetection =
    options.turnDetection === null
      ? null
      : {
          type: 'server_vad',
          threshold: options.turnDetection.threshold ?? 0.5,
          prefix_padding_ms: options.turnDetection.prefixPaddingMs ?? 600,
          silence_duration_ms: options.turnDetection.silenceDurationMs ?? 350,
        };
  return {
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: REALTIME_SAMPLE_RATE },
          transcription,
          turn_detection: turnDetection,
        },
      },
    },
  };
}

/** Mono Float32 samples at 24 kHz → base64 PCM16 (little-endian). */
function encodePcm16(samples: Float32Array): { base64: string; samples: number } {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return {
    base64: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64'),
    samples: pcm.length,
  };
}

/** A parsed server event; its fields are read through the accessors below. */
interface ServerEvent {
  type: string;
  [field: string]: unknown;
}

function parseServerEvent(data: Buffer | ArrayBuffer | Buffer[] | string): ServerEvent | null {
  let text: string;
  if (typeof data === 'string') text = data;
  else if (Array.isArray(data)) text = Buffer.concat(data).toString('utf-8');
  else if (Buffer.isBuffer(data)) text = data.toString('utf-8');
  else text = Buffer.from(data).toString('utf-8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null; // Malformed JSON: skip it, as the other providers do
  }
  if (!parsed || typeof parsed !== 'object') return null;
  return typeof (parsed as { type?: unknown }).type === 'string' ? (parsed as ServerEvent) : null;
}

function stringField(event: ServerEvent, name: string): string | undefined {
  const value = event[name];
  return typeof value === 'string' ? value : undefined;
}

function numberField(event: ServerEvent, name: string): number | undefined {
  const value = event[name];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `type (code): message` of a server `error` event or of a failed item's `error`. */
function describeServerError(event: ServerEvent): string {
  const detail =
    event.error && typeof event.error === 'object' ? (event.error as Record<string, unknown>) : {};
  const kind = typeof detail.type === 'string' ? detail.type : 'error';
  const code = typeof detail.code === 'string' ? ` (${detail.code})` : '';
  const message = typeof detail.message === 'string' ? detail.message : 'no message';
  return `${kind}${code}: ${message}`;
}

/** The first detected language code of a `completed` event, when the model reports one. */
function detectedLanguage(event: ServerEvent): string | undefined {
  const languages = event.languages;
  if (!Array.isArray(languages) || languages.length === 0) return undefined;
  const first = languages[0] as { code?: unknown } | null;
  return first && typeof first.code === 'string' ? first.code : undefined;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// ---------------------------------------------------------------------------
// One connection
// ---------------------------------------------------------------------------

/** A frame converted for the wire, placed on the session's audio clock. */
interface EncodedFrame {
  base64: string;
  /** 24 kHz samples in `base64`. */
  samples: number;
  /** Session audio offset where the frame starts, in milliseconds. */
  startMs: number;
  durationMs: number;
}

/** One utterance as one connection reports it, keyed by OpenAI's `item_id`. */
interface ItemState {
  itemId: string;
  /** Interim text so far: the item's deltas, in order. */
  text: string;
  startMs?: number;
  endMs?: number;
  interimSent: boolean;
  finished: boolean;
  /**
   * An older connection received the audio where it begins (decided on the
   * session's audio clock: its onset lies before that connection's audio
   * end): its interims are withheld and its final is checked against the
   * older connection's utterances.
   */
  overlapping: boolean;
  /**
   * Not emitted: began after its connection started draining, repeats an older
   * connection's utterance, or is a speech start whose utterance a commit
   * moved to another item.
   */
  dropped: boolean;
  /**
   * Finals of a newer connection for the same words, held while this item's
   * own final is still to come: dropped when that final has text, emitted
   * when this item fails, ends empty or is retired without a final.
   */
  heldRepeats?: TranscriptEvent[];
}

/** Where a connection stopped receiving audio, and its utterances: what a newer connection's items are checked against. */
interface ConnectionAudio {
  /** The connection's 1-based index in the session. */
  index: number;
  /** Session audio offset where it stopped receiving audio; `Infinity` while it still receives. */
  feedEndMs: number;
  /** Session audio intervals of the utterances it emits. */
  intervals: Array<{ startMs: number; endMs?: number }>;
}

/** Connecting, open (receiving audio), draining (finishing its items, no audio), closed. */
type ConnectionState = 'connecting' | 'open' | 'draining' | 'closed';

/** One WebSocket to the Realtime API: its lifecycle, the audio sent on it and its items. */
class TranscriptionConnection {
  /** 1-based index in the session, given when the session adopts the connection. */
  index = 0;
  ws: WebSocket | null = null;
  state: ConnectionState = 'connecting';
  /** `Date.now()` when the server confirmed the session update. */
  readyAt = 0;
  /** Where this connection's rollover age counts from: its own `readyAt`, or that of the dropped connection it replaces. */
  ageStartAt = 0;
  /** Session audio offset of the first frame sent on this connection. */
  baseMs: number | undefined;
  /** 24 kHz samples sent on this connection. */
  samplesSent = 0;
  /** Samples sent since the last commit. */
  samplesSinceCommit = 0;
  /** Session audio offset of the first frame sent after the last commit. */
  uncommittedFromMs: number | undefined;
  /** Commits this side sent whose `committed` has not arrived, oldest first. */
  readonly commits: Array<{ eventId: string; startMs: number; endMs: number }> = [];
  /** The server reported speech that has not stopped. */
  speaking = false;
  /**
   * The item the speech in progress will become (its `speech_started` named
   * it), until the speech stops or a commit of this side moves the utterance
   * to the committed item.
   */
  vadItemId: string | undefined;
  readonly items = new Map<string, ItemState>();
  /** Items started or committed whose transcription has not completed or failed. */
  readonly pending = new Set<string>();
  /** Session audio intervals of the utterances this connection emits, for the rollover's duplicate check. */
  readonly intervals = new Map<string, { startMs: number; endMs?: number }>();
  /** Drain once the overlap has passed and no speech is in progress. */
  drainWhenQuiet = false;
  /** The rollover from this connection was refused or failed: the session ends at its hard stop. */
  rolloverRefused = false;
  /** Why the next connection could not open; the session ends with it at the hard stop. */
  rolloverFailure: Error | undefined;
  /** Session audio offset where this connection stopped receiving audio. */
  feedEndMs: number | undefined;
  /**
   * Why the socket closed when this side did not close it: the error it
   * reported, or its close code. Set as the drop is reported, so whoever
   * awaited {@link connect} can tell a connection that dropped before the
   * session adopted it.
   */
  dropReason: Error | undefined;
  readonly timers: Array<ReturnType<typeof setTimeout>> = [];
  private lastError: Error | undefined;
  private commitCount = 0;
  private readonly idleWaiters = new Set<() => void>();
  /** Fails the connect in progress; set from the connect timer's start until the connect resolves or fails. */
  private abortConnect: ((err: Error) => void) | undefined;
  /** This socket's identity, authorization and usage reports, fixed before it opens. */
  readonly meter: SttConnectionMeter;

  constructor(
    private readonly settings: SessionSettings,
    private readonly handlers: {
      onEvent: (connection: TranscriptionConnection, event: ServerEvent) => void;
      onDrop: (connection: TranscriptionConnection, reason: Error) => void;
    }
  ) {
    this.meter = new SttConnectionMeter(
      settings.providerId,
      `openai:${settings.model}`,
      settings.model,
      settings.connectionHooks
    );
  }

  /**
   * Reserves for this exact socket before the upgrade or any configuration
   * message, then opens it ({@link connectSocket}).
   *
   * @throws {SttConnectionAuthorizationError} When the host's hooks refuse the socket, or {@link close} ended
   *   the authorization; no socket is constructed.
   */
  async connect(apiKey: string): Promise<void> {
    await this.meter.authorize();
    if (this.isClosed()) throw new SttConnectionAuthorizationError();
    await this.connectSocket(apiKey);
  }

  /**
   * Opens the socket, sends the session update and resolves once the server
   * confirms it. Rejects on a refused upgrade (with the HTTP status and body),
   * on a server `error` before the confirmation, on an early close, after
   * `connectTimeoutMs`, and when {@link close} abandons it. A connect that
   * fails reports the socket's final zero.
   */
  private connectSocket(apiKey: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let ready = false;
      let settled = false;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        this.abortConnect = undefined;
        clearTimeout(timer);
        this.state = 'closed';
        const ws = this.ws;
        this.ws = null;
        this.meter.cancelAuthorization();
        this.meter.report(0, 0, true);
        try {
          ws?.terminate();
        } catch {
          // An upgrade that never completed has no live socket to close.
        }
        reject(err);
      };
      const timer = setTimeout(() => {
        fail(
          new Error(`openai realtime transcription connect timed out after ${this.settings.connectTimeoutMs}ms`)
        );
      }, this.settings.connectTimeoutMs);
      this.abortConnect = fail;

      const attach = (ws: WebSocket) => {
        if (settled) { discardStreamingSocket(ws); return; }
        this.ws = ws;

        ws.on('unexpected-response', (_request, response) => {
          readUpgradeRefusal(response, (status, body) =>
            `openai realtime transcription ws rejected: HTTP ${status}${body ? ` - ${body.slice(0, 300)}` : ''}`,
            fail
          );
        });

        ws.on('open', () => {
          ws.send(JSON.stringify(this.settings.sessionUpdate));
        });

        ws.on('message', (data: Buffer | ArrayBuffer | Buffer[] | string) => {
          const event = parseServerEvent(data);
          if (!event) return;
          if (!ready) {
            // A connect that failed takes nothing more. ws still emits a message it was inflating or
            // parsing when terminate() ran; a late confirmation would mark the failed connection open,
            // and its close would then read as a drop and reconnect a session nobody holds.
            if (settled) return;
            if (event.type === 'session.updated') {
              ready = true;
              settled = true;
              this.abortConnect = undefined;
              clearTimeout(timer);
              this.state = 'open';
              this.readyAt = Date.now();
              if (this.ageStartAt === 0) this.ageStartAt = this.readyAt;
              resolve();
            } else if (event.type === 'error') {
              fail(sessionRefusal(
                `openai realtime transcription session update refused: ${describeServerError(event)}`,
                event.error
              ));
            }
            return;
          }
          this.handlers.onEvent(this, event);
        });

        ws.on('error', (err: Error) => {
          if (!ready) fail(err);
          else this.lastError = err;
        });

        ws.on('close', (code: number) => {
          if (!ready) {
            fail(new Error(`openai realtime transcription ws closed before the session was ready (${code})`));
            return;
          }
          if (this.state === 'closed') return; // closed by this side
          this.release();
          const reason =
            this.lastError ?? new Error(`openai realtime transcription ws closed unexpectedly (${code})`);
          this.dropReason = reason;
          // Confirmed and closed before the session adopted it: its final report goes to the host alone.
          if (this.index === 0) this.meter.report(0, this.samplesSent / REALTIME_SAMPLE_RATE, true);
          this.handlers.onDrop(this, reason);
        });
      };
      attachStreamingSocket(this.settings.url, this.settings.socketFactory, () => new WebSocket(this.settings.url,
        { headers: { ...this.settings.headers, Authorization: `Bearer ${apiKey}` } }), attach, fail);
    });
  }

  /** Sends a client event when the socket is open, and says whether it did. */
  send(event: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(event));
    return true;
  }

  /**
   * Appends one encoded frame to this connection's input buffer, and says
   * whether the socket took it. A socket that is closing takes nothing before
   * its close is reported: the frame is then not counted as sent, so the
   * session can hold it for the connection that takes over. A frame the
   * host's `beforeAudio` refuses is not sent, and the refusal ends the session.
   */
  sendAudio(frame: EncodedFrame): boolean {
    if (this.state !== 'open') return false;
    const next = (this.samplesSent + frame.samples) / REALTIME_SAMPLE_RATE;
    if (this.settings.connectionHooks?.beforeAudio?.(this.meter.opening, next) === false) {
      this.handlers.onDrop(this, new SttConnectionAuthorizationError());
      return false;
    }
    if (!this.send({ type: 'input_audio_buffer.append', audio: frame.base64 })) return false;
    if (this.baseMs === undefined) this.baseMs = frame.startMs;
    if (this.uncommittedFromMs === undefined) this.uncommittedFromMs = frame.startMs;
    this.samplesSent += frame.samples;
    this.samplesSinceCommit += frame.samples;
    return true;
  }

  /**
   * Whether the connection takes audio and a commit now: it receives audio and
   * its socket is open. A socket that is closing sends nothing before its close
   * is reported, so the session treats it as it treats a reconnect.
   */
  takesAudio(): boolean {
    return this.state === 'open' && this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Commits the input buffer when audio was appended since the last commit
   * (OpenAI refuses to commit an empty buffer), and says whether the commit
   * went out. `endMs` is the session audio offset the buffer reaches. A socket
   * that does not send records no commit, so nothing waits for its `committed`.
   */
  commit(endMs: number): boolean {
    if (this.samplesSinceCommit === 0) return false;
    const eventId = `commit_${this.index}_${this.commitCount + 1}`;
    if (!this.send({ type: 'input_audio_buffer.commit', event_id: eventId })) return false;
    this.commitCount += 1;
    this.commits.push({ eventId, startMs: this.uncommittedFromMs ?? endMs, endMs });
    this.samplesSinceCommit = 0;
    this.uncommittedFromMs = undefined;
    return true;
  }

  /** No item is waiting for its transcription and no commit is waiting for `committed`. */
  get idle(): boolean {
    return this.pending.size === 0 && this.commits.length === 0;
  }

  /** Resolves when the connection is idle or closed, or after `timeoutMs`. */
  waitIdle(timeoutMs: number): Promise<void> {
    if (this.idle || this.state === 'closed') return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.idleWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.idleWaiters.add(finish);
    });
  }

  /** Wakes the waiters of {@link waitIdle} once the connection is idle or closed. */
  settleIdle(): void {
    if (!this.idle && this.state !== 'closed') return;
    for (const finish of [...this.idleWaiters]) finish();
  }

  /**
   * Closes the socket from this side, or abandons an authorization or a
   * connect still in progress. Idempotent. A connection the session never
   * adopted reports its final usage to the host here; an adopted one is
   * reported by the session.
   */
  close(): void {
    this.meter.cancelAuthorization();
    if (this.abortConnect) {
      this.abortConnect(new Error('openai realtime transcription connect abandoned: the session closed'));
      return;
    }
    if (this.index === 0) this.meter.report(0, this.samplesSent / REALTIME_SAMPLE_RATE, true);
    if (this.state === 'closed') return;
    const ws = this.ws;
    this.release();
    if (ws && ws.readyState === WebSocket.OPEN) ws.close(1000, 'session closed');
    else ws?.terminate();
  }

  /**
   * Whether the connection has closed. A method rather than a read of
   * `state`, so a check after an `await` sees the state as it is then:
   * TypeScript keeps an earlier comparison's narrowing of `state` across the
   * `await`.
   */
  isClosed(): boolean {
    return this.state === 'closed';
  }

  /** Marks the connection closed, stops its timers and wakes its waiters. */
  private release(): void {
    this.state = 'closed';
    this.ws = null;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.length = 0;
    this.settleIdle();
  }
}

/**
 * What a connection opened to replace a dropped one takes over from it: the
 * age its rollover counts from, and the outcome of that rollover, so a refused
 * or failed rollover still ends the session at the hard stop and the host is
 * not asked again.
 */
interface RolloverClocks {
  /** Where the dropped connection's age counted from. */
  ageStartAt: number;
  /** Its rollover was refused or failed: no new approval, and the session ends at the hard stop. */
  rolloverRefused: boolean;
  /** Why its next connection could not open; the session ends with it at the hard stop. */
  rolloverFailure: Error | undefined;
}

/** A connection's rollover clocks, for the connection that replaces it. */
function rolloverClocks(connection: TranscriptionConnection): RolloverClocks {
  return {
    ageStartAt: connection.ageStartAt,
    rolloverRefused: connection.rolloverRefused,
    rolloverFailure: connection.rolloverFailure,
  };
}

/**
 * One rollover, from the host's approval to the old connection's retirement.
 * The session keeps the one in progress; a step that resumes after an `await`
 * goes on only while its operation is still that one.
 */
interface RolloverOperation {
  /** The connection rolling over. */
  old: TranscriptionConnection;
  /** Awaiting the host's approval, opening the next connection, or both connections in the session until the old one is retired. */
  phase: 'approving' | 'opening' | 'overlap';
  /** The next connection, once adopted. */
  next?: TranscriptionConnection;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/**
 * A live transcription session. Emits `transcript`, `speech_start`,
 * `speech_end`, `usage`, `warning`, `error` and `close`.
 */
class OpenAIRealtimeTranscriptionSession extends EventEmitter implements StreamingSTTSession {
  /** Connections still open or draining, oldest first. */
  private connections: TranscriptionConnection[] = [];
  private openedConnections = 0;
  private closed = false;
  /** Milliseconds of audio pushed into the session so far. */
  private sessionAudioMs = 0;
  /** Brings every frame to 24 kHz; one for the session, so its place carries from frame to frame. */
  private readonly resampler = new StreamResampler(REALTIME_SAMPLE_RATE);
  /** Frames held while no connection receives audio. */
  private backlog: EncodedFrame[] = [];
  private backlogMs = 0;
  /** Consecutive connection failures since the last final or long-lived connection. */
  private failures = 0;
  private reconnecting = false;
  /**
   * The rollover in progress, from its approval to the old connection's
   * retirement: one operation, so a step that resumes after an `await` can
   * tell whether it is still the current one.
   */
  private rolloverOp: RolloverOperation | undefined;
  /** The clocks of a next connection that dropped during its overlap, for the connection that replaces it. */
  private droppedSuccessor: RolloverClocks | undefined;
  /** The last connection is draining and the session closes after it: a drop starts no reconnect. */
  private ending = false;
  /**
   * Client commits asked for by flushes that found no connection taking audio, oldest first; sent once one
   * takes audio. A commit whose flush is still waiting has no `endMs` and covers all the audio held then; a
   * flush that stopped waiting set `endMs` to where the audio stood, so its commit covers nothing pushed later.
   */
  private deferredCommits: Array<{ endMs?: number }> = [];
  /** Waiters of {@link waitAdopted}: a flush that found no connection taking audio. */
  private adoptWaiters = new Set<() => void>();
  /** Connections still connecting (a reconnect's, or a rollover's next one): `close()` abandons them. */
  private readonly connecting = new Set<TranscriptionConnection>();
  /** Ends of the waits before a retry: `close()` calls them. */
  private readonly retryWaits = new Set<() => void>();
  private speaking = false;
  /** The connection that closed last: where its audio ended and its utterances, for the duplicate check. */
  private retired: ConnectionAudio | undefined;
  private usageTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly settings: SessionSettings,
    private readonly keyPool: OpenAIKeyPool
  ) {
    super();
  }

  /**
   * Opens the first connection, trying another usable key on a key refusal. Other setup failures
   * reject so a chain can fall back at once. A first connection whose socket closes in the turn its session
   * update is confirmed never joins the session: a replacement opens by the retry rules before the
   * start resolves, and the start rejects with the error that ends them, so the caller is not handed a
   * session that fails before it can listen.
   */
  async start(): Promise<void> {
    const first = await this.connectWithKey();
    const connection = first.dropReason ? await this.openConnection(first.dropReason) : first;
    // openConnection() resolves no connection only once the session is closed, and nobody holds it yet.
    if (!connection) return;
    this.adopt(connection);
    if (this.settings.usageIntervalMs > 0) {
      this.usageTimer = setInterval(() => this.reportUsage(), this.settings.usageIntervalMs);
    }
  }

  /**
   * Converts the frame to base64 PCM16 at 24 kHz and appends it to every open
   * connection (two during a rollover's overlap), or holds it while none takes
   * it: none is open (a reconnect), or the open one's socket is closing and its
   * drop has not been reported yet.
   */
  pushAudio(frame: AudioFrame): void {
    if (this.closed || frame.samples.length === 0 || !(frame.sampleRate > 0)) return;
    // Converted first: a frame the converter refuses (a fractional rate, a sample that is not finite) throws before
    // it moves the session's audio clock.
    const resampled = this.resampler.process(frame.samples, frame.sampleRate);
    const startMs = this.sessionAudioMs;
    const durationMs = (frame.samples.length / frame.sampleRate) * 1000;
    this.sessionAudioMs += durationMs;
    // A very short frame may complete no 24 kHz sample yet; the next frame carries its audio.
    if (resampled.length === 0) return;
    const encoded: EncodedFrame = { ...encodePcm16(resampled), startMs, durationMs };
    const receivers = this.connections.filter((connection) => connection.state === 'open');
    let taken = false;
    for (const connection of receivers) {
      if (connection.sendAudio(encoded)) taken = true;
    }
    // A refusal by the host's beforeAudio closes the session during the sends: nothing is held for it then.
    if (!taken && !this.closed) this.hold(encoded);
  }

  /**
   * Ends the current turn: commits the buffer when turn detection is off (or
   * when speech is in progress under server turn detection), then resolves
   * once every committed item's final has arrived, or after `finalTimeoutMs`.
   * During a reconnect, or while the socket is closing and its close has not
   * been reported, it first waits for the connection that takes over, which
   * commits the audio held meanwhile;
   * with client commits, the first flush after the rollover age starts the
   * rollover. The session stays open: at its end, flush before `close()` so
   * the last turn gets its final. Under server turn detection, speech is in
   * progress once the server has reported its start, so an utterance that
   * began within the voice detector's reporting latency before the call is
   * not committed, and a `close()` right after discards it.
   */
  async flush(): Promise<void> {
    if (this.closed) return;
    const lead = this.receiver();
    if (!lead) {
      // No connection takes audio now (a reconnect, or a socket that is closing before its close is
      // reported): commit once one takes over, and wait for it.
      const deferred: { endMs?: number } | undefined = this.settings.clientCommits ? {} : undefined;
      if (deferred) this.deferredCommits.push(deferred);
      await this.waitAdopted(this.settings.finalTimeoutMs);
      if (this.closed) return;
      // Still deferred: no connection took over in time. Its commit stays for the one that does, and ends
      // where the audio stands now, so audio pushed after this flush returns starts a turn of its own.
      if (deferred && this.deferredCommits.includes(deferred)) deferred.endMs = this.sessionAudioMs;
    } else if (this.settings.clientCommits || lead.speaking) {
      lead.commit(this.sessionAudioMs);
      if (this.settings.clientCommits) this.maybeRollOver(lead, 'flush');
    }
    await Promise.all(
      this.connections.map((connection) => connection.waitIdle(this.settings.finalTimeoutMs))
    );
  }

  /**
   * Resolves when a connection takes audio again (one is adopted, or a refused rollover keeps the old
   * one) or the session closes, or after `timeoutMs`. A connection adopted while its socket is already
   * closing takes nothing, so the wait goes on for the one that replaces it.
   */
  private waitAdopted(timeoutMs: number): Promise<void> {
    if (this.receiver() || this.closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.adoptWaiters.delete(wake);
        this.off('close', finish);
        resolve();
      };
      const wake = (): void => {
        if (this.receiver() || this.closed) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.adoptWaiters.add(wake);
      this.once('close', finish);
    });
  }

  /**
   * Closes every connection at once and reports their usage, abandons one
   * still connecting, ends a wait before a retry, and emits `'close'`.
   * Idempotent.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.usageTimer) clearInterval(this.usageTimer);
    this.usageTimer = undefined;
    const open = this.connections;
    this.connections = [];
    for (const connection of open) {
      connection.close();
      this.emitUsage(connection, true);
    }
    // Closing a connection still connecting abandons its connect: its socket is terminated, its timer cleared.
    for (const connection of [...this.connecting]) connection.close();
    this.connecting.clear();
    for (const finish of [...this.retryWaits]) finish();
    this.backlog = [];
    this.backlogMs = 0;
    this.deferredCommits = [];
    this.emit('close');
  }

  // -------------------------------------------------------------------------
  // Connections
  // -------------------------------------------------------------------------

  private connectWithKey(): Promise<TranscriptionConnection> {
    return this.keyPool.run(async (key) => {
      if (this.closed) throw new SttConnectionAuthorizationError();
      const connection = new TranscriptionConnection(this.settings, {
        onEvent: (current, event) => this.handleServerEvent(current, event),
        onDrop: (current, reason) => this.handleDrop(current, reason),
      });
      this.connecting.add(connection);
      try {
        await connection.connect(key);
        return connection;
      } finally {
        this.connecting.delete(connection);
      }
    });
  }

  /**
   * Makes an opened connection part of the session; it receives audio from now on. A replacement for a dropped
   * connection takes over its rollover clocks, so its deadline and hard stop are armed for the time that is left
   * and a refused or failed rollover stays so.
   */
  private adopt(connection: TranscriptionConnection, clocks?: RolloverClocks): void {
    this.openedConnections += 1;
    connection.index = this.openedConnections;
    if (clocks) {
      connection.ageStartAt = clocks.ageStartAt;
      connection.rolloverRefused = clocks.rolloverRefused;
      connection.rolloverFailure = clocks.rolloverFailure;
    }
    this.connections.push(connection);
    this.armRollover(connection);
    this.releaseBacklog(connection);
    for (const finish of [...this.adoptWaiters]) finish();
  }

  /**
   * Sends the held frames to a connection that takes audio, with the commits flushes asked for meanwhile:
   * a commit whose flush stopped waiting goes before the first frame pushed after that point, and the
   * commit of a flush still waiting after every frame. Frames its socket no longer takes (it began closing
   * after the connection opened) stay held, and so do the commits not yet sent, for the connection that
   * replaces it, whether or not any frame was held.
   */
  private releaseBacklog(connection: TranscriptionConnection): void {
    const held = this.backlog;
    this.backlog = [];
    this.backlogMs = 0;
    let refused = false;
    for (const frame of held) {
      if (!refused) {
        this.sendDeferredCommits(connection, frame.startMs);
        if (connection.sendAudio(frame)) continue;
        refused = true;
      }
      this.hold(frame);
    }
    if (!refused) this.sendDeferredCommits(connection, Infinity);
  }

  /**
   * Sends, in order, the deferred commits that end at or before `beforeMs` (every one, with `Infinity`)
   * while the connection takes audio. A commit with nothing appended since the last one sends nothing.
   */
  private sendDeferredCommits(connection: TranscriptionConnection, beforeMs: number): void {
    while (this.deferredCommits.length > 0 && connection.takesAudio()) {
      const { endMs } = this.deferredCommits[0];
      if ((endMs ?? Infinity) > beforeMs) return;
      this.deferredCommits.shift();
      connection.commit(endMs ?? this.sessionAudioMs);
    }
  }

  /** The oldest connection still receiving audio: its speech events drive `speech_start` and `speech_end`. */
  private lead(): TranscriptionConnection | undefined {
    return this.connections.find((connection) => connection.state === 'open');
  }

  /** The oldest connection that takes audio and a commit now: a flush commits on it. */
  private receiver(): TranscriptionConnection | undefined {
    return this.connections.find((connection) => connection.takesAudio());
  }

  private hold(frame: EncodedFrame): void {
    this.backlog.push(frame);
    this.backlogMs += frame.durationMs;
    while (this.backlogMs > this.settings.maxBufferedMs && this.backlog.length > 1) {
      const dropped = this.backlog.shift();
      if (!dropped) break;
      this.backlogMs -= dropped.durationMs;
    }
  }

  /**
   * A connection dropped: retire it, and reconnect when no other connection
   * receives audio. A next connection that drops during its rollover's
   * overlap leaves its clocks for the connection that replaces it once the old
   * one has drained. A connection the session has not adopted yet is left to
   * {@link start} or {@link openConnection}, which still awaits it and reads
   * its {@link TranscriptionConnection.dropReason}: a reconnect started here
   * as well would open a second connection beside the one a rollover retries.
   */
  private handleDrop(connection: TranscriptionConnection, reason: Error): void {
    if (this.closed) return;
    // The host refused audio past its funded limit: the session ends, with no reconnect to retry the refusal.
    if (reason instanceof SttConnectionAuthorizationError) {
      this.fail(reason);
      return;
    }
    // Not adopted (it has no index yet): its socket closed in the turn that confirmed it.
    if (connection.index === 0) return;
    if (Date.now() - connection.readyAt > this.settings.connectTimeoutMs) this.failures = 0;
    if (this.rolloverOp?.next === connection) this.droppedSuccessor = rolloverClocks(connection);
    this.retire(connection, true);
    if (this.lead() || this.reconnecting || this.ending) return;
    this.reconnect(reason, rolloverClocks(connection));
  }

  /**
   * Opens a replacement connection by the retry rules and adopts it with the dropped connection's rollover clocks,
   * so the rollover (and the host's approval) comes at the same time as without the drop, and a refused or failed
   * rollover stays refused or failed. When a next connection dropped during its overlap, the replacement takes that
   * connection's clocks instead, whichever connection's drop or drain started the reconnect: the host approved it
   * last. A failure beyond the retries ends the session.
   */
  private reconnect(reason: Error, clocks: RolloverClocks): void {
    const taken = this.droppedSuccessor ?? clocks;
    this.droppedSuccessor = undefined;
    this.reconnecting = true;
    this.openConnection(reason)
      .then((next) => {
        this.reconnecting = false;
        if (next) this.adopt(next, taken);
      })
      .catch((err: unknown) => {
        this.reconnecting = false;
        this.fail(toError(err));
      });
  }

  /** Ends the session after a failure it cannot recover from: `'error'`, then `'close'`. */
  private fail(err: Error): void {
    if (this.closed) return;
    this.emitErrorSafe(err);
    this.close();
  }

  /**
   * Opens a connection, retrying by the retry rules. With `firstError` (a
   * drop), the first attempt waits too. A connection whose socket closes in
   * the turn its session update is confirmed is a failed attempt like any
   * other. A connection still connecting is in {@link connecting}, and a wait
   * before a retry in {@link retryWaits}, so `close()` ends both at once.
   * Resolves `undefined` when the session closed meanwhile; rejects with the
   * error that ended the retries.
   */
  private async openConnection(firstError?: Error): Promise<TranscriptionConnection | undefined> {
    let lastError = firstError;
    for (;;) {
      if (this.closed) return undefined;
      if (lastError) {
        const classified = VoicePipelineError.classifyError(lastError, {
          kind: 'stt',
          provider: this.settings.providerId,
        });
        if (!classified.retryable || this.failures >= this.settings.maxRetries) {
          throw new VoicePipelineError({
            kind: 'stt',
            provider: this.settings.providerId,
            errorClass: classified.errorClass,
            message: `openai realtime transcription gave up after ${this.failures} ${this.failures === 1 ? 'retry' : 'retries'}: ${classified.message}`,
            cause: lastError,
            retryable: false,
          });
        }
        const delay = this.failures === 0 ? FIRST_RETRY_DELAY_MS : this.settings.retryIntervalMs;
        this.failures += 1;
        await this.waitRetry(delay);
        if (this.closed) return undefined;
      }
      let connection: TranscriptionConnection;
      try {
        connection = await this.connectWithKey();
      } catch (err) {
        // A funding refusal is no failed attempt: it uses no retry and opens no other socket.
        if (err instanceof SttConnectionAuthorizationError) throw err;
        lastError = toError(err);
        continue;
      }
      if (this.closed) {
        connection.close();
        return undefined;
      }
      if (connection.dropReason) {
        // Its socket closed in the turn that confirmed it, before this went on: a failed attempt.
        lastError = connection.dropReason;
        continue;
      }
      return connection;
    }
  }

  /** Waits `ms` before a retry; `close()` ends the wait at once and clears its timer. */
  private waitRetry(ms: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.retryWaits.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.retryWaits.add(finish);
    });
  }

  /**
   * Takes a connection out of the session and closes it. With `retract`, an
   * item that sent interim text but will get no final gets an empty final, so
   * a consumer keyed by `itemId` drops the interim. A newer connection's final
   * held for an item that gets no final is emitted. Keeps the connection's
   * utterance intervals for the duplicate check, reports its usage, and ends
   * the rollover from it.
   */
  private retire(connection: TranscriptionConnection, retract: boolean): void {
    if (!this.connections.includes(connection)) return;
    this.connections = this.connections.filter((other) => other !== connection);
    if (connection.feedEndMs === undefined) connection.feedEndMs = this.sessionAudioMs;
    connection.close();
    for (const item of connection.items.values()) {
      if (item.finished || item.dropped) continue;
      connection.intervals.delete(item.itemId);
      if (retract && item.interimSent) this.emit('transcript', this.transcriptEvent(item, '', true));
      this.releaseRepeats(item);
    }
    this.retired = {
      index: connection.index,
      feedEndMs: connection.feedEndMs,
      intervals: [...connection.intervals.values()],
    };
    this.emitUsage(connection, true);
    // The rollover from this connection is over: complete once it drains, cut short when it drops.
    if (this.rolloverOp?.old === connection) this.rolloverOp = undefined;
    this.setSpeaking(this.lead()?.speaking ?? false);
  }

  // -------------------------------------------------------------------------
  // Server events
  // -------------------------------------------------------------------------

  private handleServerEvent(connection: TranscriptionConnection, event: ServerEvent): void {
    if (this.closed || connection.state === 'closed') return;
    switch (event.type) {
      case 'input_audio_buffer.speech_started':
        this.onSpeechStarted(connection, event);
        break;
      case 'input_audio_buffer.speech_stopped':
        this.onSpeechStopped(connection, event);
        break;
      case 'input_audio_buffer.committed':
        this.onCommitted(connection, event);
        break;
      case 'conversation.item.input_audio_transcription.delta':
        this.onDelta(connection, event);
        break;
      case 'conversation.item.input_audio_transcription.completed':
        this.onCompleted(connection, event);
        break;
      case 'conversation.item.input_audio_transcription.failed':
        this.onFailed(connection, event);
        break;
      case 'error':
        this.onServerError(connection, event);
        break;
      default:
        // session.updated, conversation.item.* and the like carry nothing this session maps.
        break;
    }
  }

  /** A server `error`: the session stays open (most Realtime errors are recoverable). */
  private onServerError(connection: TranscriptionConnection, event: ServerEvent): void {
    const detail =
      event.error && typeof event.error === 'object' ? (event.error as Record<string, unknown>) : {};
    const at = connection.commits.findIndex((commit) => commit.eventId === detail.event_id);
    if (at >= 0) {
      // A commit this side sent was refused (for example an empty buffer): no item follows it.
      connection.commits.splice(at, 1);
      connection.settleIdle();
    }
    this.emitWarning(new Error(`openai realtime transcription server error: ${describeServerError(event)}`));
  }

  /** The item an event names, created on first sight. */
  private item(connection: TranscriptionConnection, itemId: string): ItemState {
    let item = connection.items.get(itemId);
    if (!item) {
      item = {
        itemId,
        text: '',
        interimSent: false,
        finished: false,
        // Decided again on the audio clock once the item's start is known.
        overlapping: this.heardByOlder(connection, undefined),
        dropped: false,
      };
      connection.items.set(itemId, item);
    }
    return item;
  }

  /**
   * Whether a connection older than this one (a lower index) received the
   * audio where an item of this one begins, so both may transcribe it.
   * Decided on the session's audio clock, not by which connections are open
   * when the item's first event arrives: the onset (the start plus the prefix
   * padding) lies before the older connection's audio end, for those still
   * open or draining and for the one retired last. With no start yet, an
   * older connection still in the session counts. Only server turn detection
   * overlaps connections; client commits hand over at a turn boundary.
   */
  private heardByOlder(connection: TranscriptionConnection, startMs: number | undefined): boolean {
    if (this.settings.clientCommits) return false;
    if (startMs === undefined) return this.connections.some((other) => other.index < connection.index);
    const onsetMs = startMs + this.settings.prefixPaddingMs;
    return this.olderConnections(connection).some((older) => onsetMs < older.feedEndMs);
  }

  /**
   * The connections older than this one (a lower index): those still open or
   * draining, with `Infinity` as the audio end of one still receiving audio,
   * and the one retired last.
   */
  private olderConnections(connection: TranscriptionConnection): ConnectionAudio[] {
    const olders: ConnectionAudio[] = [];
    if (this.retired && this.retired.index < connection.index) olders.push(this.retired);
    for (const other of this.connections) {
      if (other.index < connection.index) {
        olders.push({
          index: other.index,
          feedEndMs: other.feedEndMs ?? Infinity,
          intervals: [...other.intervals.values()],
        });
      }
    }
    return olders;
  }

  /** Session audio offset of a connection-relative offset from the server. */
  private toSessionMs(connection: TranscriptionConnection, offsetMs: number | undefined): number | undefined {
    if (offsetMs === undefined) return undefined;
    return (connection.baseMs ?? this.sessionAudioMs) + offsetMs;
  }

  private onSpeechStarted(connection: TranscriptionConnection, event: ServerEvent): void {
    const itemId = stringField(event, 'item_id');
    if (itemId) {
      const item = this.item(connection, itemId);
      connection.vadItemId = itemId;
      // Speech heard after a connection began draining belongs to the next connection.
      if (connection.state === 'draining') item.dropped = true;
      item.startMs = this.toSessionMs(connection, numberField(event, 'audio_start_ms'));
      item.overlapping = this.heardByOlder(connection, item.startMs);
      if (!item.dropped) {
        connection.pending.add(itemId);
        if (item.startMs !== undefined) connection.intervals.set(itemId, { startMs: item.startMs });
      }
    }
    if (connection.state !== 'open') return;
    connection.speaking = true;
    if (this.lead() === connection) this.setSpeaking(true, itemId);
  }

  private onSpeechStopped(connection: TranscriptionConnection, event: ServerEvent): void {
    const itemId = stringField(event, 'item_id');
    // The speech has stopped: a later commit of this side moves no utterance.
    connection.vadItemId = undefined;
    if (itemId) {
      const item = this.item(connection, itemId);
      item.endMs = this.toSessionMs(connection, numberField(event, 'audio_end_ms'));
      const interval = connection.intervals.get(itemId);
      if (interval) interval.endMs = item.endMs;
    }
    if (connection.state !== 'open') return;
    connection.speaking = false;
    if (this.lead() === connection) {
      this.setSpeaking(false, itemId);
      this.maybeRollOver(connection, 'speech_stopped');
    }
    if (connection.drainWhenQuiet) void this.drain(connection, false);
  }

  private onCommitted(connection: TranscriptionConnection, event: ServerEvent): void {
    const itemId = stringField(event, 'item_id');
    const known = itemId ? connection.items.get(itemId) : undefined;
    // Server turn detection commits on its own after speech_stopped; any other
    // `committed` answers this side's oldest commit.
    const ours = known?.endMs === undefined ? connection.commits.shift() : undefined;
    if (itemId) {
      const item = this.item(connection, itemId);
      if (ours) {
        // A commit during speech can name another item than speech_started did: the utterance moves here.
        this.moveSpeechItem(connection, item);
        if (item.startMs === undefined) {
          item.startMs = ours.startMs;
          item.overlapping = this.heardByOlder(connection, item.startMs);
        }
        if (item.endMs === undefined) item.endMs = ours.endMs;
        if (connection.speaking) {
          connection.speaking = false;
          if (this.lead() === connection) this.setSpeaking(false, item.itemId);
        }
      }
      if (!item.dropped && !item.finished) {
        connection.pending.add(itemId);
        if (item.startMs !== undefined) {
          connection.intervals.set(itemId, { startMs: item.startMs, endMs: item.endMs });
        }
      }
    }
    connection.settleIdle();
  }

  /**
   * A commit of this side during speech can give the utterance another id
   * than its `speech_started` named ("unless the client manually commits the
   * audio buffer during VAD activation"). The utterance moves to the
   * committed item, which keeps the start the speech began at; the item
   * `speech_started` named is finished and dropped, so no flush or drain
   * waits for its final and its open interval leaves the duplicate check.
   */
  private moveSpeechItem(connection: TranscriptionConnection, committed: ItemState): void {
    const startedId = connection.vadItemId;
    connection.vadItemId = undefined;
    if (startedId === undefined || startedId === committed.itemId) return;
    const started = connection.items.get(startedId);
    if (!started || started.finished) return;
    if (committed.startMs === undefined && started.startMs !== undefined) {
      committed.startMs = started.startMs;
      committed.overlapping = started.overlapping;
    }
    started.finished = true;
    started.dropped = true;
    if (started.heldRepeats) {
      committed.heldRepeats = [...(committed.heldRepeats ?? []), ...started.heldRepeats];
      started.heldRepeats = undefined;
    }
    connection.pending.delete(startedId);
    connection.intervals.delete(startedId);
  }

  private onDelta(connection: TranscriptionConnection, event: ServerEvent): void {
    const itemId = stringField(event, 'item_id');
    const delta = stringField(event, 'delta');
    if (!itemId || !delta) return;
    const item = this.item(connection, itemId);
    if (item.dropped || item.finished) return;
    item.text += delta;
    if (item.overlapping || !this.settings.interimResults) return;
    item.interimSent = true;
    this.emit('transcript', this.transcriptEvent(item, item.text, false));
  }

  private onCompleted(connection: TranscriptionConnection, event: ServerEvent): void {
    const itemId = stringField(event, 'item_id');
    if (!itemId) return;
    const item = this.item(connection, itemId);
    // A recognised utterance resets the consecutive failure count.
    this.failures = 0;
    this.finishItem(connection, item);
    if (item.dropped) return;
    const transcript = stringField(event, 'transcript') ?? '';
    const final = this.transcriptEvent(item, transcript, true, detectedLanguage(event));
    const repeated = item.overlapping ? this.repeatedUtterance(connection, item) : undefined;
    if (repeated) {
      // An older connection carries these words: drop this final, or hold it on
      // the older item until that item's own final shows whether it is needed.
      item.dropped = true;
      connection.intervals.delete(itemId);
      if (repeated !== 'emitted' && transcript) {
        repeated.heldRepeats = [...(repeated.heldRepeats ?? []), final];
      }
      return;
    }
    if (transcript) {
      // This connection carries these words: a newer connection's final held for them is not needed.
      item.heldRepeats = undefined;
      this.emit('transcript', final);
      return;
    }
    // Nothing recognised: the words are no reason to drop a newer connection's
    // final, and one held for them is emitted.
    connection.intervals.delete(itemId);
    if (item.interimSent) this.emit('transcript', final);
    this.releaseRepeats(item);
  }

  private onFailed(connection: TranscriptionConnection, event: ServerEvent): void {
    const itemId = stringField(event, 'item_id');
    if (!itemId) return;
    const item = this.item(connection, itemId);
    this.finishItem(connection, item);
    connection.intervals.delete(itemId);
    if (item.dropped) return;
    this.emitWarning(
      new Error(`openai realtime transcription failed for item ${itemId}: ${describeServerError(event)}`)
    );
    if (item.interimSent) this.emit('transcript', this.transcriptEvent(item, '', true));
    // A newer connection's final held for these words now carries them.
    this.releaseRepeats(item);
  }

  private finishItem(connection: TranscriptionConnection, item: ItemState): void {
    item.finished = true;
    connection.pending.delete(item.itemId);
    connection.settleIdle();
  }

  private transcriptEvent(
    item: ItemState,
    text: string,
    isFinal: boolean,
    detected?: string
  ): TranscriptEvent {
    const event: TranscriptEvent = { text, confidence: 1, words: [], isFinal, itemId: item.itemId };
    if (item.startMs !== undefined) event.startMs = Math.round(item.startMs);
    if (item.endMs !== undefined) event.endMs = Math.round(item.endMs);
    if (isFinal && item.startMs !== undefined && item.endMs !== undefined) {
      event.durationMs = Math.max(0, Math.round(item.endMs - item.startMs));
    }
    const language = detected ?? this.settings.language;
    if (language) event.language = language;
    return event;
  }

  /**
   * Reports a change of the lead connection's speech as `'speech_start'` or
   * `'speech_end'`, with the item the server named for it ({@link SttSpeechEdge}),
   * so an endpoint detector pairs a speech end with that item's final alone.
   * A change no server event names an item for (a connection that stops
   * leading) passes no argument.
   *
   * @param speaking - Whether the user now speaks.
   * @param itemId - The input item the speech belongs to, when the server named one.
   */
  private setSpeaking(speaking: boolean, itemId?: string): void {
    if (this.speaking === speaking) return;
    this.speaking = speaking;
    const edge: SttSpeechEdge | undefined = itemId ? { itemId } : undefined;
    if (edge) this.emit(speaking ? 'speech_start' : 'speech_end', edge);
    else this.emit(speaking ? 'speech_start' : 'speech_end');
  }

  // -------------------------------------------------------------------------
  // Rollover
  // -------------------------------------------------------------------------

  /** Starts the deadline and hard-stop clocks of a newly adopted connection. */
  private armRollover(connection: TranscriptionConnection): void {
    const rollover = this.settings.rollover;
    if (!rollover) return;
    // Counted from the connection's clock start: its own, or the dropped connection's it replaces.
    const elapsed = Math.max(0, Date.now() - connection.ageStartAt);
    connection.timers.push(
      setTimeout(() => {
        if (!connection.rolloverRefused) void this.rollOver(connection, 'deadline');
      }, Math.max(0, rollover.deadlineMs - elapsed)),
      setTimeout(() => this.hardStop(connection), Math.max(0, rollover.hardStopMs - elapsed))
    );
  }

  /** Rolls over at an end of speech or a flush once the connection is older than `afterMs`. */
  private maybeRollOver(connection: TranscriptionConnection, reason: 'speech_stopped' | 'flush'): void {
    const rollover = this.settings.rollover;
    if (!rollover || this.rolloverOp || connection.rolloverRefused) return;
    if (Date.now() - connection.ageStartAt < rollover.afterMs) return;
    void this.rollOver(connection, reason);
  }

  /**
   * Asks `approve`, opens the next connection and starts the old connection's
   * drain, as one operation. After each `await` it goes on only while that
   * operation is still the session's current one: the session's close, a drop
   * of the old connection, and the old connection's hard stop before the next
   * one is adopted end it, and the rollover of a connection that replaced a
   * dropped one is another operation, which a late step of this one leaves
   * alone. Nothing compares `old.state` after an `await`: TypeScript keeps
   * the guard's narrowing of it to `'open'` across the `await`, and retiring
   * `old` ends the operation, so the identity check covers a drop.
   */
  private async rollOver(
    old: TranscriptionConnection,
    reason: OpenAIRealtimeRolloverRequest['reason']
  ): Promise<void> {
    const rollover = this.settings.rollover;
    if (!rollover || this.closed || this.rolloverOp || old.state !== 'open') return;
    const op: RolloverOperation = { old, phase: 'approving' };
    this.rolloverOp = op;
    if (this.settings.clientCommits) {
      // The client decides where turns end: the old connection takes no more
      // audio (at the deadline it commits what it holds first), and what
      // follows waits for the next connection.
      if (reason === 'deadline') old.commit(this.sessionAudioMs);
      this.stopFeeding(old);
    }
    let approved = true;
    if (rollover.approve) {
      try {
        approved = (await rollover.approve({ connectionIndex: this.openedConnections + 1, reason })) !== false;
      } catch (err) {
        approved = false;
        this.emitWarning(toError(err));
      }
    }
    if (this.closed || this.rolloverOp !== op) return;
    if (!approved) {
      this.keepOldConnection(old);
      return;
    }
    op.phase = 'opening';
    let next: TranscriptionConnection | undefined;
    try {
      next = await this.openConnection();
    } catch (err) {
      if (this.closed || this.rolloverOp !== op) return;
      // Keep transcribing on the old connection; the session ends with this error at its hard stop.
      old.rolloverFailure = toError(err);
      this.keepOldConnection(old);
      return;
    }
    if (!next) return;
    if (this.closed || this.rolloverOp !== op) {
      // The old connection dropped meanwhile (a reconnect took over) or reached its hard stop.
      next.close();
      return;
    }
    this.adopt(next);
    op.phase = 'overlap';
    op.next = next;
    if (this.settings.clientCommits) {
      void this.drain(old, false);
      return;
    }
    old.timers.push(
      setTimeout(() => {
        old.drainWhenQuiet = true;
        if (!old.speaking) void this.drain(old, false);
      }, rollover.overlapMs)
    );
  }

  /**
   * No next connection: the old one keeps the audio (held frames first) until its hard stop. A flush that
   * found no connection taking audio waits for one, as during a reconnect, and goes on now that this one does.
   */
  private keepOldConnection(old: TranscriptionConnection): void {
    old.rolloverRefused = true;
    this.rolloverOp = undefined;
    if (old.state === 'draining') {
      old.state = 'open';
      old.feedEndMs = undefined;
      this.releaseBacklog(old);
      for (const finish of [...this.adoptWaiters]) finish();
    }
  }

  /** The connection takes no more audio from now on. */
  private stopFeeding(connection: TranscriptionConnection): void {
    connection.state = 'draining';
    connection.drainWhenQuiet = false;
    connection.feedEndMs = this.sessionAudioMs;
    connection.speaking = false;
    this.setSpeaking(this.lead()?.speaking ?? false);
  }

  /**
   * Stops sending audio to a connection, lets it finish the items it holds,
   * then retires it. With `commit`, the buffer becomes a last item; without,
   * audio that is not yet an item is cleared, so no fragment of an utterance
   * the next connection holds whole is transcribed here. A connection that
   * already stopped taking audio is only waited for and retired.
   */
  private async drain(connection: TranscriptionConnection, commit: boolean): Promise<void> {
    if (connection.isClosed()) return;
    if (connection.state === 'open') {
      if (commit) connection.commit(this.sessionAudioMs);
      else connection.send({ type: 'input_audio_buffer.clear' });
      this.stopFeeding(connection);
    }
    await connection.waitIdle(this.settings.finalTimeoutMs);
    // Closed meanwhile, or already retired: it dropped, or another drain of it (the hard stop's) finished first.
    if (this.closed || !this.connections.includes(connection)) return;
    this.retire(connection, true);
    // The connection that took over may have dropped during the overlap, leaving nothing that takes audio;
    // reconnect() then gives the replacement that connection's clocks.
    if (!this.lead() && !this.reconnecting && !this.ending) {
      this.reconnect(
        new Error('openai realtime transcription: the connection that took over dropped during the overlap'),
        rolloverClocks(connection)
      );
    }
  }

  /**
   * The connection reached `hardStopMs`. A rollover from it whose next
   * connection is not adopted yet is over: an approval still awaited counts as
   * refused, and a next connection still opening is closed when it opens. The
   * connection is drained with a commit, or, when it already stopped taking
   * audio (a client-commit rollover stops it before the approval), waited for
   * and retired. When no connection follows it, the session ends after the
   * drain with `'error'`, then `'close'`: the error of a rollover that could not
   * open its connection, or one that names the hard stop. It is no end the host
   * asked for, though a `flush()` came before it. A next connection that dropped
   * during its overlap counts as following it: the reconnect after the drain
   * takes its place.
   */
  private hardStop(connection: TranscriptionConnection): void {
    if (this.closed || connection.isClosed()) return;
    const op = this.rolloverOp;
    if (op?.old === connection && op.phase !== 'overlap') this.rolloverOp = undefined;
    const followed =
      this.droppedSuccessor !== undefined ||
      this.connections.some((other) => other !== connection && other.state === 'open');
    if (!followed) this.ending = true;
    void this.drain(connection, true).then(() => {
      if (followed || this.closed) return;
      this.fail(connection.rolloverFailure ?? new Error('openai realtime transcription: the connection reached its hard stop with no next connection'));
    });
  }

  /**
   * The utterance of an older connection that an item of a newer one repeats:
   * an older connection heard the item's onset (its start plus the prefix
   * padding lies before that connection's audio end) and the item lies within
   * one of that connection's utterances, give or take `matchToleranceMs`.
   * `'emitted'` when the older connection has emitted that utterance's final
   * (the connection retired last keeps only those); the older item while its
   * final is still to come; `undefined` when the item repeats nothing.
   */
  private repeatedUtterance(
    connection: TranscriptionConnection,
    item: ItemState
  ): ItemState | 'emitted' | undefined {
    const rollover = this.settings.rollover;
    const startMs = item.startMs;
    if (!rollover || startMs === undefined) return undefined;
    const onsetMs = startMs + this.settings.prefixPaddingMs;
    const tolerance = rollover.matchToleranceMs;
    const within = (interval: { startMs: number; endMs?: number }): boolean =>
      startMs >= interval.startMs - tolerance &&
      (interval.endMs === undefined || item.endMs === undefined || item.endMs <= interval.endMs + tolerance);
    const retired = this.retired;
    if (
      retired &&
      retired.index < connection.index &&
      onsetMs < retired.feedEndMs &&
      retired.intervals.some(within)
    ) {
      return 'emitted';
    }
    for (const older of this.connections) {
      if (older.index >= connection.index || onsetMs >= (older.feedEndMs ?? Infinity)) continue;
      for (const [itemId, interval] of older.intervals) {
        if (!within(interval)) continue;
        const olderItem = older.items.get(itemId);
        return olderItem && !olderItem.finished ? olderItem : 'emitted';
      }
    }
    return undefined;
  }

  /** Emits the finals of newer connections held for an item whose own final will not carry the words. */
  private releaseRepeats(item: ItemState): void {
    const held = item.heldRepeats ?? [];
    item.heldRepeats = undefined;
    for (const final of held) this.emit('transcript', final);
  }

  // -------------------------------------------------------------------------
  // Usage
  // -------------------------------------------------------------------------

  private emitUsage(connection: TranscriptionConnection, final: boolean): void {
    if (connection.index === 0) return;
    const usage = connection.meter.report(connection.index, connection.samplesSent / REALTIME_SAMPLE_RATE, final);
    if (usage) this.emit('usage', usage);
  }

  private reportUsage(): void {
    for (const connection of this.connections) this.emitUsage(connection, false);
  }

  // -------------------------------------------------------------------------
  // Errors
  // -------------------------------------------------------------------------

  /**
   * Emit `'error'` only when a listener exists: an unlistened EventEmitter
   * `'error'` throws and takes the whole process down.
   */
  private emitErrorSafe(err: Error): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    } else {
      console.warn(`[${this.settings.providerId}] session error (no listener attached):`, err.message);
    }
  }

  private emitWarning(err: Error): void {
    const warning = VoicePipelineError.classifyError(err, {
      kind: 'stt',
      provider: this.settings.providerId,
    });
    if (this.listenerCount('warning') > 0) {
      this.emit('warning', warning);
    } else {
      console.warn(`[${this.settings.providerId}] ${warning.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Provider (Factory)
// ---------------------------------------------------------------------------

function resolveSettings(
  providerId: string,
  config: OpenAIRealtimeTranscriptionSTTConfig,
  sessionConfig: StreamingSTTConfig
): SessionSettings {
  const model = config.model ?? DEFAULT_MODEL;
  const options = sessionConfig.providerOptions ?? {};
  const prompt = typeof options.prompt === 'string' ? options.prompt : config.prompt;
  const safetyIdentifier =
    typeof options.safetyIdentifier === 'string' ? options.safetyIdentifier : config.safetyIdentifier;
  const language = toTranscriptionLanguage(sessionConfig.language);
  const turnDetection =
    config.turnDetection !== undefined ? config.turnDetection : takesClientCommits(model) ? null : {};
  const headers: Record<string, string> = {};
  if (safetyIdentifier) headers['OpenAI-Safety-Identifier'] = safetyIdentifier;
  const rollover = config.rollover === false ? undefined : (config.rollover ?? {});
  return {
    providerId,
    model,
    url: buildTranscriptionUrl(config.baseUrl, model),
    headers,
    socketFactory: config.socketFactory,
    sessionUpdate: buildSessionUpdate({ model, language, prompt, turnDetection }),
    clientCommits: turnDetection === null,
    prefixPaddingMs: turnDetection?.prefixPaddingMs ?? 600,
    language,
    interimResults: sessionConfig.interimResults !== false,
    connectTimeoutMs: config.connectTimeoutMs ?? 10_000,
    maxRetries: config.maxRetries ?? 3,
    retryIntervalMs: config.retryIntervalMs ?? 2_000,
    maxBufferedMs: config.maxBufferedMs ?? 10_000,
    finalTimeoutMs: config.finalTimeoutMs ?? 5_000,
    usageIntervalMs: config.usageIntervalMs ?? 0,
    connectionHooks: sessionConfig.connectionHooks,
    rollover: rollover
      ? {
          afterMs: rollover.afterMs ?? 55 * MINUTE_MS,
          deadlineMs: rollover.deadlineMs ?? 58 * MINUTE_MS,
          overlapMs: rollover.overlapMs ?? 3_000,
          hardStopMs: rollover.hardStopMs ?? 59.5 * MINUTE_MS,
          matchToleranceMs: rollover.matchToleranceMs ?? 500,
          approve: rollover.approve,
        }
      : null,
  };
}

/**
 * Streaming STT provider for OpenAI's Realtime transcription sessions.
 * Implements {@link IStreamingSTT} for use with `VoicePipelineOrchestrator`
 * and `StreamingSTTChain`, both exported from `@framers/agentos/io/voice-pipeline`.
 *
 * @example
 * ```typescript
 * const stt = new OpenAIRealtimeTranscriptionSTT({
 *   apiKey: process.env.OPENAI_API_KEY!,
 *   model: 'gpt-4o-mini-transcribe',
 *   usageIntervalMs: 15_000,
 * });
 * const session = await stt.startSession({ language: 'en-US' });
 * session.on('transcript', (event) => console.log(event.itemId, event.isFinal, event.text));
 * session.on('usage', (usage) => console.log(usage.connectionIndex, usage.audioSeconds));
 * ```
 */
export class OpenAIRealtimeTranscriptionSTT implements IStreamingSTT, HealthyProvider {
  readonly providerId = 'openai-realtime-transcription';
  readonly isStreaming = true;
  readonly priority: number;
  readonly capabilities: ProviderCapabilities;
  private readonly keyPool: OpenAIKeyPool;
  private readonly healthProbe: NonNullable<OpenAIRealtimeTranscriptionSTTConfig['healthProbe']>;

  constructor(private readonly config: OpenAIRealtimeTranscriptionSTTConfig) {
    this.keyPool = new OpenAIKeyPool(config.apiKey, this.providerId, config.keyPool);
    this.priority = config.priority ?? 15;
    this.capabilities = defaultCapabilities({
      languages: ['*'],
      streaming: true,
      costTier: 'standard',
      latencyClass: 'realtime',
      ...(config.capabilities ?? {}),
    });
    this.healthProbe = config.healthProbe ?? ((apiKey) => defaultOpenAIProbe(apiKey, this.keyPool.size > 1, config.baseUrl));
  }

  async healthCheck(): Promise<HealthCheckResult> {
    if (!this.keyPool.hasKeys) {
      return { ok: false, error: { class: 'auth', message: 'no api key available' } };
    }
    try {
      const res = await this.keyPool.checkHealth((key) => this.healthProbe(key));
      if (res.ok) return { ok: true, latencyMs: res.latencyMs };
      const classified = VoicePipelineError.classifyError(new Error(`HTTP ${res.status}`), {
        kind: 'stt',
        provider: this.providerId,
      });
      return {
        ok: false,
        latencyMs: res.latencyMs,
        error: { class: classified.errorClass, message: `HTTP ${res.status}` },
      };
    } catch (err) {
      const classified = VoicePipelineError.classifyError(err, { kind: 'stt', provider: this.providerId });
      return { ok: false, error: { class: classified.errorClass, message: classified.message } };
    }
  }

  /**
   * Opens a transcription session with a key from the pool. Resolves once
   * OpenAI confirms the session update. Key refusals try the next usable key.
   * Other setup failures reject so a `StreamingSTTChain` (exported from
   * `@framers/agentos/io/voice-pipeline`) falls back.
   * A first connection that closes as its session update is confirmed is
   * replaced by the retry rules first: this resolves once the replacement is
   * open, and rejects with the error that ends the retries.
   */
  async startSession(config?: StreamingSTTConfig): Promise<StreamingSTTSession> {
    const settings = resolveSettings(this.providerId, this.config, config ?? {});
    const session = new OpenAIRealtimeTranscriptionSession(settings, this.keyPool);
    await session.start();
    return session;
  }
}
