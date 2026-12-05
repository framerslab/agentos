import { vi } from 'vitest';
import type { NodeAudioBackend } from '../backends.js';

/**
 * A microphone the test speaks into and a speaker that records what it is given. `holdDrain()` makes `drain()` wait
 * until the test releases it, as a speaker still playing would.
 */
export function fakeBackend() {
  let onFrame: ((pcm: Int16Array) => void) | undefined;
  const played: { samples: number; sampleRate: number }[] = [];
  let held: { promise: Promise<void>; release(): void } | undefined;
  const backend = {
    id: 'fake',
    startCapture: vi.fn(async (listener: (pcm: Int16Array) => void, _options?: { sampleRate?: number; frameLength?: number }) => { onFrame = listener; }),
    stopCapture: vi.fn(async () => { onFrame = undefined; }),
    play: vi.fn(async (pcm: Int16Array, sampleRate: number) => { played.push({ samples: pcm.length, sampleRate }); }),
    drain: vi.fn(async (_signal?: AbortSignal) => { await held?.promise; }),
    stopPlayback: vi.fn(async () => { held?.release(); }),
    release: vi.fn(async () => { onFrame = undefined; held?.release(); }),
  } satisfies NodeAudioBackend;
  return {
    backend,
    played,
    /** The samples the speaker has been given. */
    playedSamples: () => played.reduce((sum, entry) => sum + entry.samples, 0),
    speak: (pcm: Int16Array) => onFrame?.(pcm),
    holdDrain() {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      held = { promise, release: () => { held = undefined; release(); } };
      return () => held?.release();
    },
  };
}
