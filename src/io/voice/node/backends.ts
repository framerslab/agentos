/**
 * @module voice/node/backends
 *
 * A microphone and a speaker for a voice session in Node, behind one small contract, so a command-line program talks
 * to an agent with no browser: `NodeAudioDeviceTransport` runs on any {@link NodeAudioBackend}, and
 * {@link loadNodeAudioBackend} gives the default one, Picovoice's PvRecorder and PvSpeaker, loaded only when it is asked
 * for. Both are optional peers that run on the machine with no key and no network; a program that passes its own
 * backend installs neither.
 */
import type { ModuleImporter } from '../../speech/probe.js';
import { StreamResampler } from '../../voice-pipeline/providers/StreamResampler.js';

/** A microphone and a speaker, as the device transport needs them. */
export interface NodeAudioBackend {
  /** The backend's name, for diagnostics. */
  readonly id: string;
  /**
   * Starts capture: mono PCM16 frames at `sampleRate` (16,000 by default) handed to `onFrame`. A started capture is
   * left as it is. A capture that fails after it has started (the device lost, a read that throws) ends, frees its
   * device and calls `onError`; the next `startCapture()` starts again.
   */
  startCapture(onFrame: (pcm: Int16Array) => void, options?: { sampleRate?: number; frameLength?: number; onError?: (error: Error) => void }): Promise<void>;
  /** Stops capture; no frame is handed on after it resolves. */
  stopCapture(): Promise<void>;
  /**
   * Queues mono PCM16 at `sampleRate` for the speaker, after what is already queued; resolves once all of it is queued
   * (a block at another rate first waits for the audio before it to play).
   */
  play(pcm: Int16Array, sampleRate: number): Promise<void>;
  /** Resolves once everything queued has played, or at once when `signal` aborts. */
  drain(signal?: AbortSignal): Promise<void>;
  /** Stops playback and drops everything queued. */
  stopPlayback(): Promise<void>;
  /** Stops capture and playback and frees both devices. */
  release(): Promise<void>;
}

/** The packages the default backend loads. */
export const NODE_AUDIO_BACKEND_PACKAGES = ['@picovoice/pvrecorder-node', '@picovoice/pvspeaker-node'] as const;

/** The members of `@picovoice/pvrecorder-node`'s `PvRecorder` the backend uses. */
export interface PvRecorderLike {
  readonly sampleRate: number;
  start(): void;
  stop(): void;
  read(): Promise<Int16Array>;
  release(): void;
}

/** The members of `@picovoice/pvspeaker-node`'s `PvSpeaker` the backend uses. */
export interface PvSpeakerLike {
  start(): void;
  stop(): void;
  write(pcm: ArrayBuffer): number;
  release(): void;
}

/** The two classes the default backend is built from. */
export interface PvAudioClasses {
  PvRecorder: new (frameLength: number, deviceIndex?: number, bufferedFramesCount?: number) => PvRecorderLike;
  PvSpeaker: new (sampleRate: number, bitsPerSample: number, options?: { bufferSizeSecs?: number; deviceIndex?: number }) => PvSpeakerLike;
}

/** The seconds of audio the speaker's buffer holds; the device transport writes at most a fraction of a second ahead. */
const SPEAKER_BUFFER_SECONDS = 10;
/** How long a write waits for room in the speaker's buffer before it tries again, in milliseconds. */
const WRITE_RETRY_MS = 20;

/**
 * The default backend on PvRecorder and PvSpeaker.
 *
 * Capture reads one frame at a time (`read()`) and converts it to the asked rate when the recorder's differs. Playback
 * writes each block into the speaker's buffer and keeps a playout clock: the moment the last queued sample ends, from
 * the samples written and the rate. `drain()` resolves when the clock has run out. `stopPlayback()` releases the speaker,
 * which drops its buffer, and the next `play()` opens it again.
 */
export function createPvAudioBackend(classes: PvAudioClasses, options: { deviceIndex?: number } = {}): NodeAudioBackend {
  const deviceIndex = options.deviceIndex ?? -1;
  let recorder: PvRecorderLike | undefined;
  let reading: Promise<void> | undefined;
  let speaker: { device: PvSpeakerLike; sampleRate: number } | undefined;
  let playoutEnd = 0;
  /** Advanced by each stop and release: a block that waited across one is dropped, not played on a new speaker. */
  let playback = 0;
  const drains = new Set<() => void>();
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  const settleDrains = (): void => {
    if (drainTimer) { clearTimeout(drainTimer); drainTimer = undefined; }
    const remaining = playoutEnd - Date.now();
    if (remaining > 0) { drainTimer = setTimeout(settleDrains, remaining); return; }
    for (const resolve of [...drains]) resolve();
    drains.clear();
  };
  const closeSpeaker = (): void => {
    playback += 1;
    const current = speaker;
    speaker = undefined;
    playoutEnd = Date.now();
    if (current) {
      try { current.device.stop(); } catch { /* A speaker that never started has nothing to stop. */ }
      current.device.release();
    }
    settleDrains();
  };

  return {
    id: 'pvrecorder',
    async startCapture(onFrame, captureOptions = {}) {
      if (recorder) return;
      const sampleRate = captureOptions.sampleRate ?? 16_000;
      const device = new classes.PvRecorder(captureOptions.frameLength ?? 512, deviceIndex);
      recorder = device;
      device.start();
      const resampler = device.sampleRate === sampleRate ? undefined : new StreamResampler(sampleRate);
      reading = (async () => {
        while (recorder === device) {
          let frame: Int16Array;
          try { frame = await device.read(); } catch (error) {
            // A read that fails while the capture is on loses the microphone: the capture ends and says so. One that
            // fails because stopCapture() stopped the device is the end of the capture.
            if (recorder === device) {
              recorder = undefined;
              try { device.stop(); } catch { /* The lost device may refuse to stop. */ }
              try { device.release(); } catch { /* The lost device may refuse to release. */ }
              captureOptions.onError?.(error instanceof Error ? error : new Error(String(error)));
            }
            break;
          }
          if (recorder !== device) break;
          if (!resampler) { onFrame(frame); continue; }
          const floats = Float32Array.from(frame, (s) => s / 0x8000);
          const converted = resampler.process(floats, device.sampleRate);
          if (converted.length > 0) onFrame(Int16Array.from(converted, (s) => Math.max(-32768, Math.min(32767, Math.round(s * 0x8000)))));
        }
      })();
    },
    async stopCapture() {
      const device = recorder;
      recorder = undefined;
      if (!device) return;
      // A recorder that refuses to stop is still released.
      try { device.stop(); } finally {
        await reading?.catch(() => {});
        device.release();
      }
    },
    async play(pcm, sampleRate) {
      if (pcm.length === 0) return;
      // A block at another rate waits for what the current speaker holds to play, then opens a speaker at its rate.
      if (speaker && speaker.sampleRate !== sampleRate) {
        const before = playback;
        await this.drain();
        // A stop or a release while it waited means the block is no longer wanted.
        if (playback !== before) return;
        closeSpeaker();
      }
      if (!speaker) {
        const device = new classes.PvSpeaker(sampleRate, 16, { bufferSizeSecs: SPEAKER_BUFFER_SECONDS, deviceIndex });
        try { device.start(); } catch (error) { device.release(); throw error; }
        speaker = { device, sampleRate };
      }
      const current = speaker;
      // The speaker takes what fits its buffer and says how many samples it took; the rest is written as room frees.
      let rest = pcm.slice();
      while (rest.length > 0 && speaker === current) {
        const accepted = Math.max(0, Math.min(rest.length, current.device.write(rest.buffer)));
        if (accepted > 0) {
          playoutEnd = Math.max(playoutEnd, Date.now()) + (accepted * 1000) / sampleRate;
          rest = rest.slice(accepted);
        }
        if (rest.length > 0) await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY_MS));
      }
    },
    drain(signal) {
      if (signal?.aborted || playoutEnd <= Date.now()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = (): void => { drains.delete(done); signal?.removeEventListener('abort', done); resolve(); };
        drains.add(done);
        signal?.addEventListener('abort', done, { once: true });
        settleDrains();
      });
    },
    async stopPlayback() { closeSpeaker(); },
    async release() {
      // The speaker is freed even when the recorder refuses to stop; that failure is still reported.
      try { await this.stopCapture(); } finally { closeSpeaker(); }
    },
  };
}

/** Reads a named export of a module, as an ES module or as a CommonJS module's `default` gives it. */
function exported<T>(module: unknown, name: string): T | undefined {
  const value = module as Record<string, unknown> | undefined;
  return (value?.[name] ?? (value?.default as Record<string, unknown> | undefined)?.[name]) as T | undefined;
}

/**
 * The backend a device session runs on: the one given, or PvRecorder with PvSpeaker loaded through `importer` (by
 * default a dynamic import of a variable specifier, so a bundle does not follow it).
 *
 * @throws {Error} When the default backend's packages cannot be loaded; the message names both to install.
 */
export async function loadNodeAudioBackend(choice: 'pvrecorder' | NodeAudioBackend = 'pvrecorder', importer?: ModuleImporter): Promise<NodeAudioBackend> {
  if (typeof choice === 'object') return choice;
  if (choice !== 'pvrecorder') throw new Error(`Unknown Node audio backend: ${String(choice)}`);
  const load = importer ?? ((specifier: string) => import(/* webpackIgnore: true */ /* @vite-ignore */ specifier));
  let recorderModule: unknown; let speakerModule: unknown;
  try {
    [recorderModule, speakerModule] = await Promise.all(NODE_AUDIO_BACKEND_PACKAGES.map((specifier) => load(specifier)));
  } catch {
    throw new Error(`The Node audio backend needs ${NODE_AUDIO_BACKEND_PACKAGES.join(' and ')}: install both, or pass a backend of your own.`);
  }
  const PvRecorder = exported<PvAudioClasses['PvRecorder']>(recorderModule, 'PvRecorder');
  const PvSpeaker = exported<PvAudioClasses['PvSpeaker']>(speakerModule, 'PvSpeaker');
  if (typeof PvRecorder !== 'function' || typeof PvSpeaker !== 'function') {
    throw new Error(`The Node audio backend needs ${NODE_AUDIO_BACKEND_PACKAGES.join(' and ')}: install both, or pass a backend of your own.`);
  }
  return createPvAudioBackend({ PvRecorder, PvSpeaker });
}
