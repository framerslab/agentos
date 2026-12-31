/** Identifies a reader's stop across layers that receive only the signal. */
export class StreamReaderClosed extends DOMException {
  constructor() {
    super('Stream reader closed', 'AbortError');
  }
}

/**
 * The first stop wins. A nested stream (a fallback or a guarded source)
 * recognizes its parent's close by the reason carried down to it. Closing
 * just that source never aborts its parent or the caller's signal.
 */
export function streamStop(caller?: AbortSignal) {
  const reader = new AbortController();
  const signal = caller ? AbortSignal.any([caller, reader.signal]) : reader.signal;
  return {
    signal,
    interrupt() {
      if (!signal.aborted) reader.abort(new StreamReaderClosed());
      return reader.signal.aborted;
    },
    get left() {
      return signal.reason instanceof StreamReaderClosed;
    },
  };
}

/**
 * Let a reader interrupt work a generator is awaiting. The generator itself
 * queues return and throw behind next, so tell the work to stop first. At a
 * yield (ordinary break), or after completion, let normal cleanup take over.
 * Only wrap a fresh generator owned by this stream.
 */
export function interruptibleStream<T, R, N>(
  stream: AsyncGenerator<T, R, N>,
  interrupt: () => void,
): AsyncGenerator<T, R, N> {
  const next = stream.next.bind(stream);
  const close = stream.return.bind(stream);
  const fail = stream.throw.bind(stream);
  let pending = 0;
  let ended = false;
  stream.next = async (...args) => {
    pending++;
    try {
      const result = await next(...args);
      if (result.done) ended = true;
      return result;
    } finally {
      pending--;
    }
  };
  stream.return = (value) => {
    if (pending && !ended) interrupt();
    return close(value);
  };
  stream.throw = (error) => {
    if (pending && !ended) interrupt();
    return fail(error);
  };
  return stream;
}
