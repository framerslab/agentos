/**
 * @module voice/node/pushToTalk
 *
 * Push-to-talk on a terminal: a key on standard input opens a user turn and commits it, on a session whose turn
 * detection is `'manual'`. A terminal in raw mode sends a key when it is pressed and again while it is held (the
 * keyboard's auto-repeat), and nothing when it is let go, so:
 *
 * - `'toggle'` (the default): the first press opens the turn (`startUserTurn()`), the next commits it.
 * - `'hold'`: the press opens the turn, auto-repeat keeps it open, and the turn is committed once no repeat has come
 *   for `releaseMs`, which is longer than a keyboard's delay before it starts repeating.
 *
 * Escape discards the open turn (`clearUserTurn()`). Ctrl+C restores the terminal and raises `SIGINT`, as it would
 * without raw mode. The returned function, and the session's close, restore standard input as it was.
 */
import type { VoiceSession } from '../types.js';

/** The session controls push-to-talk drives. */
export type PushToTalkSession = Pick<VoiceSession, 'startUserTurn' | 'commitUserTurn' | 'clearUserTurn'> & {
  once?(event: 'close', listener: () => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
};

/** The members of a terminal's readable stream push-to-talk uses: `process.stdin`'s. */
export interface PushToTalkInput {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  on(event: 'data', listener: (data: Buffer | string) => void): unknown;
  off(event: 'data', listener: (data: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
  readonly isPaused?: () => boolean;
}

/** Options of {@link pushToTalk}. */
export interface PushToTalkOptions {
  /**
   * The key, as the terminal sends it in raw mode.
   * @defaultValue ' ' (the space bar)
   */
  key?: string;
  /** @defaultValue 'toggle' */
  mode?: 'hold' | 'toggle';
  /**
   * `'hold'` only: how long after the last auto-repeat the key counts as let go, in milliseconds.
   * @defaultValue 600
   */
  releaseMs?: number;
  /**
   * How long after the key is let go the turn is committed, for a recognizer whose last words arrive after the key.
   * @defaultValue 0
   */
  commitDelayMs?: number;
  /** @defaultValue process.stdin */
  input?: PushToTalkInput;
  /** Called on Ctrl+C once standard input is restored; by default the process is sent `SIGINT`. */
  onInterrupt?: () => void;
}

/** Escape and Ctrl+C as a terminal sends them in raw mode. */
const ESCAPE = '\u001b';
const CTRL_C = '\u0003';

/**
 * Drives a session's user turns from a key on a terminal.
 *
 * @returns A function that stops push-to-talk and restores standard input; it is called by the session's close too.
 */
export function pushToTalk(session: PushToTalkSession, options: PushToTalkOptions = {}): () => void {
  const input = options.input ?? (process.stdin as unknown as PushToTalkInput);
  const key = options.key ?? ' ';
  const mode = options.mode ?? 'toggle';
  const releaseMs = options.releaseMs ?? 600;
  const commitDelayMs = options.commitDelayMs ?? 0;
  const wasRaw = input.isRaw === true;
  const wasPaused = input.isPaused?.() ?? true;
  let open = false;
  let stopped = false;
  let release: ReturnType<typeof setTimeout> | undefined;
  let commit: ReturnType<typeof setTimeout> | undefined;

  const commitTurn = (): void => {
    open = false;
    if (release) { clearTimeout(release); release = undefined; }
    if (commitDelayMs <= 0) { session.commitUserTurn(); return; }
    commit = setTimeout(() => { commit = undefined; session.commitUserTurn(); }, commitDelayMs);
  };
  const openTurn = (): void => {
    if (commit) { clearTimeout(commit); commit = undefined; session.commitUserTurn(); }
    open = true;
    session.startUserTurn();
  };

  const onData = (data: Buffer | string): void => {
    const text = typeof data === 'string' ? data : data.toString('utf8');
    if (text === CTRL_C) {
      stop();
      if (options.onInterrupt) options.onInterrupt(); else process.kill(process.pid, 'SIGINT');
      return;
    }
    if (text === ESCAPE) {
      if (release) { clearTimeout(release); release = undefined; }
      // A turn still open, or let go and waiting for its delayed commit, is discarded.
      const pending = commit !== undefined;
      if (commit) { clearTimeout(commit); commit = undefined; }
      if (open || pending) { open = false; session.clearUserTurn(); }
      return;
    }
    // Auto-repeat, or a fast typist, can deliver several presses in one read.
    if (text.length === 0 || text.split(key).join('') !== '') return;
    if (mode === 'toggle') {
      const presses = text.length / key.length;
      for (let i = 0; i < presses; i += 1) { if (open) commitTurn(); else openTurn(); }
      return;
    }
    if (!open) openTurn();
    if (release) clearTimeout(release);
    release = setTimeout(() => { release = undefined; if (open) commitTurn(); }, releaseMs);
  };

  function stop(): void {
    if (stopped) return;
    stopped = true;
    if (release) clearTimeout(release);
    if (commit) clearTimeout(commit);
    input.off('data', onData);
    session.off?.('close', stop);
    if (input.isTTY && input.setRawMode) input.setRawMode(wasRaw);
    if (wasPaused) input.pause();
  }

  if (input.isTTY && input.setRawMode) input.setRawMode(true);
  input.on('data', onData);
  input.resume();
  session.once?.('close', stop);
  return stop;
}
