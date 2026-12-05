import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pushToTalk, type PushToTalkInput } from '../pushToTalk.js';

/** A terminal's standard input in raw mode, as the test types into it. */
function terminal() {
  const stream = new EventEmitter();
  let raw = false; let paused = true;
  const input = Object.assign(stream, {
    isTTY: true,
    get isRaw() { return raw; },
    setRawMode: vi.fn((mode: boolean) => { raw = mode; }),
    resume: vi.fn(() => { paused = false; }),
    pause: vi.fn(() => { paused = true; }),
    isPaused: () => paused,
  }) as unknown as PushToTalkInput & EventEmitter & { setRawMode: ReturnType<typeof vi.fn> };
  return { input, type: (text: string) => stream.emit('data', Buffer.from(text)), raw: () => raw, paused: () => paused };
}

/** A session whose turn controls the test reads, and which can close. */
function session() {
  const events = new EventEmitter();
  const calls: string[] = [];
  return {
    calls,
    close: () => events.emit('close'),
    startUserTurn: vi.fn(() => { calls.push('start'); }),
    commitUserTurn: vi.fn(() => { calls.push('commit'); }),
    clearUserTurn: vi.fn(() => { calls.push('clear'); }),
    once: (event: 'close', listener: () => void) => events.once(event, listener),
    off: (event: 'close', listener: () => void) => events.off(event, listener),
  };
}

afterEach(() => { vi.useRealTimers(); });

describe('pushToTalk', () => {
  it('opens a turn on the first press and commits it on the next, in raw mode, and restores the terminal', () => {
    const t = terminal(); const s = session();
    const stop = pushToTalk(s, { input: t.input });
    expect(t.raw()).toBe(true); expect(t.paused()).toBe(false);
    t.type(' '); t.type('x'); t.type(' ');
    expect(s.calls).toEqual(['start', 'commit']);
    stop();
    expect(t.raw()).toBe(false); expect(t.paused()).toBe(true);
    t.type(' ');
    expect(s.calls).toEqual(['start', 'commit']);
  });

  it("holds the turn open through the keyboard's auto-repeat and commits it once the repeats stop", () => {
    vi.useFakeTimers();
    const t = terminal(); const s = session();
    pushToTalk(s, { input: t.input, mode: 'hold', key: 't', releaseMs: 600 });
    t.type('t');
    for (let i = 0; i < 6; i += 1) { vi.advanceTimersByTime(50); t.type('tt'); }
    expect(s.calls).toEqual(['start']);
    vi.advanceTimersByTime(599);
    expect(s.calls).toEqual(['start']);
    vi.advanceTimersByTime(1);
    expect(s.calls).toEqual(['start', 'commit']);
  });

  it('discards the open turn on Escape, and commits after commitDelayMs', () => {
    vi.useFakeTimers();
    const t = terminal(); const s = session();
    pushToTalk(s, { input: t.input, commitDelayMs: 300 });
    t.type(' '); t.type('\u001b');
    expect(s.calls).toEqual(['start', 'clear']);
    t.type('\u001b');
    expect(s.calls).toEqual(['start', 'clear']);
    t.type(' '); t.type(' ');
    expect(s.calls).toEqual(['start', 'clear', 'start']);
    vi.advanceTimersByTime(300);
    expect(s.calls).toEqual(['start', 'clear', 'start', 'commit']);
  });

  it('restores the terminal and hands on Ctrl+C, and stops when the session closes', () => {
    const t = terminal(); const s = session();
    const interrupted = vi.fn();
    pushToTalk(s, { input: t.input, onInterrupt: interrupted });
    t.type('\u0003');
    expect(interrupted).toHaveBeenCalledOnce();
    expect(t.raw()).toBe(false);
    const u = terminal(); const r = session();
    pushToTalk(r, { input: u.input });
    r.close();
    expect(u.raw()).toBe(false);
    u.type(' ');
    expect(r.calls).toEqual([]);
  });

  it('discards a turn on Escape while its delayed commit waits, and takes each press of a chunk', () => {
    vi.useFakeTimers();
    const t = terminal(); const s = session();
    pushToTalk(s, { input: t.input, commitDelayMs: 300 });
    t.type(' '); t.type(' '); t.type('\u001b');
    vi.advanceTimersByTime(300);
    expect(s.calls).toEqual(['start', 'clear']);
    const u = terminal(); const r = session();
    pushToTalk(r, { input: u.input });
    u.type('  ');
    expect(r.calls).toEqual(['start', 'commit']);
  });
});
