/** Why a stream's own signal fires when its reader leaves it. */
class StreamReaderClosed extends DOMException {
  constructor() {
    super('Stream reader closed', 'AbortError');
  }
}

/** Whether a stream's signal fired because its reader left, and not by its caller or a deadline. */
export function readerLeft(signal: AbortSignal | undefined): boolean {
  return signal?.reason instanceof StreamReaderClosed;
}

/** `instanceof` as a plain boolean: a polyfill's signal, or another realm's, is a signal and no instance of this one. */
const isOwnRealm = (signal: unknown): boolean => signal instanceof AbortSignal;

/**
 * A signal for the work a stream starts, which fires with the caller's or when the stream's reader leaves. The first
 * of the two wins. A nested stream (a fallback, a guarded source) reads its parent's reader leaving off the reason it
 * inherits. Leaving a stream never fires the signal of its parent or of the caller.
 */
export function streamStop(caller?: AbortSignal) {
  const reader = new AbortController();
  let signal = reader.signal;
  let release = (): void => undefined;
  if (caller && isOwnRealm(caller)) {
    signal = AbortSignal.any([caller, reader.signal]);
  } else if (caller?.aborted) {
    reader.abort(caller.reason);
  } else if (caller) {
    const follow = (): void => reader.abort(caller.reason);
    caller.addEventListener('abort', follow, { once: true });
    release = () => caller.removeEventListener('abort', follow);
  }
  return {
    signal,
    /** The stream has ended: a caller's signal of another realm is listened to no longer. */
    release,
    /** The reader leaves. Answers false when the caller stopped the stream first. */
    interrupt(): boolean {
      if (!signal.aborted && !caller?.aborted) reader.abort(new StreamReaderClosed());
      return readerLeft(signal);
    },
    get left(): boolean {
      return readerLeft(signal);
    },
  };
}

/**
 * Tells a stream's work at once that its reader leaves. A generator queues `return` and `throw` behind a `next` that is
 * waiting, so `leave` runs before them. It does not run for a stream that was never read or has ended. `over` runs
 * once, when the stream has ended or its reader has left. Only wrap a fresh generator owned by this stream.
 */
export function interruptibleStream<T, R, N>(
  stream: AsyncGenerator<T, R, N>,
  leave: () => void,
  over?: () => void,
): AsyncGenerator<T, R, N> {
  const next = stream.next.bind(stream);
  const close = stream.return.bind(stream);
  const fail = stream.throw.bind(stream);
  let started = false;
  let ended = false;
  const end = (): void => {
    if (!ended) over?.();
    ended = true;
  };
  const leaving = (): void => {
    if (started && !ended) leave();
    end();
  };
  stream.next = async (...args) => {
    started = true;
    try {
      const result = await next(...args);
      if (result.done) end();
      return result;
    } catch (error) {
      end();
      throw error;
    }
  };
  stream.return = (value) => {
    leaving();
    return close(value);
  };
  stream.throw = (error) => {
    leaving();
    return fail(error);
  };
  return stream;
}
