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
  if (caller && isOwnRealm(caller)) {
    signal = AbortSignal.any([caller, reader.signal]);
  } else if (caller?.aborted) {
    reader.abort(caller.reason);
  } else {
    caller?.addEventListener('abort', () => reader.abort(caller.reason), { once: true });
  }
  return {
    signal,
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
 * waiting, so `leave` runs before them. It is told whether anything had reached the reader, and it does not run for a
 * stream that was never read or has ended. Only wrap a fresh generator owned by this stream.
 */
export function interruptibleStream<T, R, N>(
  stream: AsyncGenerator<T, R, N>,
  leave: (received: boolean) => void,
): AsyncGenerator<T, R, N> {
  const next = stream.next.bind(stream);
  const close = stream.return.bind(stream);
  const fail = stream.throw.bind(stream);
  let started = false;
  let ended = false;
  let received = false;
  const leaving = (): void => {
    if (started && !ended) leave(received);
  };
  stream.next = async (...args) => {
    started = true;
    try {
      const result = await next(...args);
      if (result.done) ended = true;
      else received = true;
      return result;
    } catch (error) {
      ended = true;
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
