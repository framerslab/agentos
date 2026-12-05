import { vi } from 'vitest';
import type { NodeAudioBackend } from '../backends.js';

/**
 * A microphone the test speaks into and a speaker that records what it is given. `holdDrain()` makes `drain()` wait
 * until the test releases it, as a speaker still playing would.
 */
export function fakeBackend() {
  let onFrame: ((pcm: Int16Array) => void) | undefined;
  let onError: ((error: Error) => void) | undefined;
  const played: { samples: number; sampleRate: number }[] = [];
  const order: string[] = [];
  let held: { promise: Promise<void>; release(): void } | undefined;
  let playHeld: Promise<void> | undefined;
  const backend = {
    id: 'fake',
    startCapture: vi.fn(async (listener: (pcm: Int16Array) => void, options?: { sampleRate?: number; frameLength?: number; onError?: (error: Error) => void }) => { onFrame = listener; onError = options?.onError; }),
    stopCapture: vi.fn(async () => { onFrame = undefined; }),
    play: vi.fn(async (pcm: Int16Array, sampleRate: number) => {
      await playHeld;
      played.push({ samples: pcm.length, sampleRate });
      order.push('played');
    }),
    drain: vi.fn(async (_signal?: AbortSignal) => { await held?.promise; }),
    stopPlayback: vi.fn(async () => { order.push('stopped'); held?.release(); }),
    release: vi.fn(async () => { onFrame = undefined; held?.release(); }),
  } satisfies NodeAudioBackend;
  return {
    backend,
    played,
    /** The samples the speaker has been given. */
    playedSamples: () => played.reduce((sum, entry) => sum + entry.samples, 0),
    speak: (pcm: Int16Array) => onFrame?.(pcm),
    /** The order of completed writes and speaker stops. */
    order,
    /** The microphone fails while capture is on. */
    loseMicrophone: (error: Error) => onError?.(error),
    /** Holds every write until the test releases it, as a backend that queues asynchronously would. */
    holdPlay() {
      let release!: () => void;
      playHeld = new Promise<void>((resolve) => { release = resolve; });
      return () => { playHeld = undefined; release(); };
    },
    holdDrain() {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      held = { promise, release: () => { held = undefined; release(); } };
      return () => held?.release();
    },
  };
}
