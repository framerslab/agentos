/**
 * @fileoverview A fake carrier media-stream WebSocket for tests: it speaks Twilio's, Telnyx's or Plivo's documented
 * stream frames to a {@link TelephonyStreamTransport} in carrier mode and records what the transport writes back.
 *
 * @module @framers/agentos/io/channels/telephony/testing/FakeCarrierSocket
 */

import { EventEmitter } from 'node:events';
import { convertPcmToMulaw8k } from '../telephony-audio.js';
import type { TelephonySocket } from '../TelephonyStreamTransport.js';

/** The carriers whose stream frames the fake speaks. */
export type FakeCarrier = 'twilio' | 'telnyx' | 'plivo';

/** One frame the transport wrote to the fake socket, read back. */
export interface FakeCarrierWrite {
  /** `media` for audio, `mark` for a playback checkpoint, `clear` for a cleared queue, `other` for anything else. */
  kind: 'media' | 'mark' | 'clear' | 'other';
  /** The checkpoint's name, for a mark. */
  name?: string;
  /** PCMU bytes, for media. */
  bytes?: number;
}

/** Options for {@link FakeCarrierSocket}. */
export interface FakeCarrierSocketOptions {
  /** The stream's id (default `MZ00000000000000000000000000000000`). */
  streamSid?: string;
  /** The call's id as the carrier names it (default `CA00000000000000000000000000000000`). */
  callSid?: string;
  /**
   * Whether the fake echoes each playback checkpoint the transport writes, as the carrier does once the audio before
   * it has played: `true` at once (default), a number to echo after that many milliseconds, `false` never.
   */
  echoMarks?: boolean | number;
}

/** PCMU bytes in one 20 ms media frame at 8 kHz. */
const FRAME_BYTES = 160;

/**
 * A carrier media-stream socket for tests. It has the shape {@link TelephonyStreamTransport} takes, emits the
 * carrier's frames as `message` events (`start`, `media`, `dtmf`, mark echoes, `stop`) and records every frame the
 * transport writes in {@link written}. Identities are plainly fake; no real number or account appears in a frame.
 *
 * @example
 * ```typescript
 * const socket = new FakeCarrierSocket('twilio');
 * const transport = new TelephonyStreamTransport(socket, new TwilioMediaStreamParser({ protocol: 'carrier' }), { protocol: 'carrier' });
 * socket.start();
 * socket.pressKey('1');
 * ```
 */
export class FakeCarrierSocket extends EventEmitter implements TelephonySocket {
  /** The stream's id. */
  readonly streamSid: string;
  /** The call's id as the carrier names it. */
  readonly callSid: string;
  /** Bytes queued for sending; always 0. */
  readonly bufferedAmount = 0;
  private readonly writes: FakeCarrierWrite[] = [];
  private readonly echoMarks: boolean | number;
  private sequence = 0;
  private chunk = 0;
  private timestampMs = 0;
  private closed = false;

  constructor(readonly carrier: FakeCarrier, options: FakeCarrierSocketOptions = {}) {
    super();
    this.streamSid = options.streamSid ?? 'MZ00000000000000000000000000000000';
    this.callSid = options.callSid ?? 'CA00000000000000000000000000000000';
    this.echoMarks = options.echoMarks ?? true;
  }

  /** Every frame the transport wrote, read back, oldest first. */
  get written(): readonly FakeCarrierWrite[] {
    return this.writes;
  }

  /** Whether the socket has closed, by either side. */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * The carrier's `start` frame, declaring PCMU at 8 kHz mono. `metadata` becomes Twilio's custom parameters and is
   * merged into the start object for Telnyx and Plivo.
   */
  start(metadata: Record<string, string> = {}): void {
    const sequence = this.next();
    if (this.carrier === 'twilio') {
      this.deliver({ event: 'start', sequenceNumber: sequence, streamSid: this.streamSid, start: { streamSid: this.streamSid, callSid: this.callSid, accountSid: 'AC00000000000000000000000000000000', tracks: ['inbound'], customParameters: metadata, mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } } });
    } else if (this.carrier === 'telnyx') {
      this.deliver({ event: 'start', sequence_number: sequence, stream_id: this.streamSid, start: { ...metadata, call_control_id: this.callSid, media_format: { encoding: 'PCMU', sample_rate: 8000, channels: 1 } } });
    } else {
      this.deliver({ event: 'start', sequenceNumber: Number(sequence), start: { ...metadata, streamId: this.streamSid, callId: this.callSid, mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000 } } });
    }
  }

  /**
   * The caller's audio: PCM16 at `sampleRate`, converted to PCMU at 8 kHz and sent as 20 ms media frames with
   * consecutive sequence numbers, chunk numbers and timestamps.
   */
  sendCallerAudio(pcm16: Int16Array, sampleRate: number): void {
    const mulaw = convertPcmToMulaw8k(Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength), sampleRate);
    for (let at = 0; at < mulaw.length; at += FRAME_BYTES) {
      const payload = mulaw.subarray(at, at + FRAME_BYTES).toString('base64');
      const sequence = this.next();
      const chunk = String(++this.chunk);
      const timestamp = String(this.timestampMs);
      this.timestampMs += Math.round(Math.min(FRAME_BYTES, mulaw.length - at) / 8);
      const media = { track: 'inbound', chunk, timestamp, payload };
      if (this.carrier === 'twilio') this.deliver({ event: 'media', sequenceNumber: sequence, streamSid: this.streamSid, media });
      else if (this.carrier === 'telnyx') this.deliver({ event: 'media', sequence_number: sequence, stream_id: this.streamSid, media });
      else this.deliver({ event: 'media', sequenceNumber: Number(sequence), streamId: this.streamSid, media: { ...media, chunk: Number(chunk), timestamp: Number(timestamp) } });
    }
  }

  /** The caller presses a key: the carrier's stream `dtmf` frame. */
  pressKey(digit: string, durationMs?: number): void {
    const sequence = this.next();
    const dtmf = { digit, ...(durationMs !== undefined ? { duration: durationMs } : {}) };
    if (this.carrier === 'twilio') this.deliver({ event: 'dtmf', sequenceNumber: sequence, streamSid: this.streamSid, dtmf: { track: 'inbound_track', ...dtmf } });
    else if (this.carrier === 'telnyx') this.deliver({ event: 'dtmf', sequence_number: sequence, stream_id: this.streamSid, dtmf });
    else this.deliver({ event: 'dtmf', sequenceNumber: Number(sequence), streamId: this.streamSid, dtmf });
  }

  /** The caller hangs up: the carrier's `stop` frame, then the socket closes. */
  hangup(): void {
    if (this.closed) return;
    const sequence = this.next();
    if (this.carrier === 'twilio') this.deliver({ event: 'stop', sequenceNumber: sequence, streamSid: this.streamSid, stop: { callSid: this.callSid } });
    else if (this.carrier === 'telnyx') this.deliver({ event: 'stop', sequence_number: sequence, stream_id: this.streamSid });
    else this.deliver({ event: 'stop', sequenceNumber: Number(sequence), streamId: this.streamSid });
    this.closeSocket();
  }

  /** Records a frame the transport wrote, and echoes a playback checkpoint as `echoMarks` says. */
  send(data: Buffer | string, callback?: (error?: Error) => void): void {
    if (this.closed) {
      callback?.(new Error('socket closed'));
      return;
    }
    const write = this.read(data);
    this.writes.push(write);
    callback?.();
    if (write.kind === 'mark' && write.name && this.echoMarks !== false) {
      const name = write.name;
      const echo = (): void => this.echoMark(name);
      if (this.echoMarks === true) queueMicrotask(echo);
      else setTimeout(echo, this.echoMarks);
    }
  }

  /** Closes the socket from the host's side. */
  close(_code?: number, _reason?: string): void {
    this.closeSocket();
  }

  private echoMark(name: string): void {
    if (this.closed) return;
    const sequence = this.next();
    if (this.carrier === 'twilio') this.deliver({ event: 'mark', sequenceNumber: sequence, streamSid: this.streamSid, mark: { name } });
    else if (this.carrier === 'telnyx') this.deliver({ event: 'mark', sequence_number: sequence, stream_id: this.streamSid, mark: { name } });
    else this.deliver({ event: 'playedStream', sequenceNumber: Number(sequence), streamId: this.streamSid, name });
  }

  private read(data: Buffer | string): FakeCarrierWrite {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(data.toString()) as Record<string, unknown>;
    } catch {
      return { kind: 'other' };
    }
    const event = frame.event;
    if (event === 'media' || event === 'playAudio') {
      const payload = (frame.media as { payload?: unknown } | undefined)?.payload;
      return { kind: 'media', bytes: typeof payload === 'string' ? Buffer.from(payload, 'base64').length : 0 };
    }
    if (event === 'mark' || event === 'checkpoint') {
      const name = event === 'checkpoint' ? frame.name : (frame.mark as { name?: unknown } | undefined)?.name;
      return typeof name === 'string' ? { kind: 'mark', name } : { kind: 'mark' };
    }
    if (event === 'clear' || event === 'clearAudio') return { kind: 'clear' };
    return { kind: 'other' };
  }

  private next(): string {
    return String(++this.sequence);
  }

  private deliver(frame: Record<string, unknown>): void {
    if (this.closed) return;
    this.emit('message', JSON.stringify(frame));
  }

  private closeSocket(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', 1000, Buffer.from('closed'));
  }
}
