/**
 * @file textSource.ts
 * Reading the text a guard wraps, from a web stream or an async iterable, in one way for every guard.
 */
import { StreamReaderClosed } from '../../utils/interruptibleStream.js';

function isReadableStream(source: unknown): source is ReadableStream<string> {
  return (
    Boolean(source) &&
    typeof source === 'object' &&
    typeof (source as ReadableStream<string>).getReader === 'function'
  );
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('guardStream aborted');
}

/** The promise's outcome, or the signal's reason as soon as it fires. */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const handleAbort = (): void => reject(abortError(signal));
    // The read itself may have fired it, before anybody listened.
    if (signal.aborted) handleAbort();
    signal.addEventListener('abort', handleAbort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', handleAbort));
  });
}

/**
 * The text of a source, piece by piece. An abort ends a read that waits, with the signal's reason. A source left before
 * its end is told to stop, and nobody waits for its answer: that can be queued behind a read that never settles.
 */
export async function* readTextSource(
  source: AsyncIterable<string> | ReadableStream<string>,
  signal?: AbortSignal,
): AsyncGenerator<string, void, undefined> {
  const reader = isReadableStream(source) ? source.getReader() : undefined;
  const iterator = isReadableStream(source) ? undefined : source[Symbol.asyncIterator]();
  // A source that ended, or failed by itself, has nothing left to stop.
  let open = true;
  // Forward the stop in this turn, before a later caller abort can reach
  // the same source. A foreign iterator may throw or never answer.
  const close = () => {
    if (!open) return;
    open = false;
    try {
      const closing = reader ? reader.cancel(signal?.reason) : iterator!.return?.();
      void Promise.resolve(closing).catch(() => undefined);
    } catch {
      // Cleanup cannot replace the reason for leaving.
    }
  };
  const pull = async (): Promise<{ done?: boolean; value?: unknown }> => {
    try {
      const piece = await (reader ? reader.read() : iterator!.next());
      if (piece.done) open = false;
      return piece;
    } catch (error) {
      open = false;
      throw error;
    }
  };
  signal?.addEventListener('abort', close, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw abortError(signal);
      const { done, value } = await raceWithAbort(pull(), signal);
      if (done) return;
      if (typeof value === 'string') yield value;
    }
  } catch (error) {
    if (!(error instanceof StreamReaderClosed)) throw error;
  } finally {
    signal?.removeEventListener('abort', close);
    close();
    reader?.releaseLock();
  }
}
