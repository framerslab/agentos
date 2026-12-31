/**
 * @module core/llm/providers/sse
 *
 * Server-sent event framing for fetch response bodies and Axios Node streams.
 * Providers interpret the data and decide when their answer is complete.
 */

type WebReader = ReadableStreamDefaultReader<Uint8Array>;
type NodeBody = NodeJS.ReadableStream & { destroy?: () => void; close?: () => void };

/** Provider policies for reading an SSE response. */
export interface SseOptions {
  /** Cancel an outstanding web read when the request no longer carries the caller's signal. */
  signal?: AbortSignal;
  /** Bound each web read, including the first one after the headers. */
  idle?: { ms: number; error: () => Error };
  /** On early exit, has the provider already seen the payload that ends the answer? */
  answerComplete?: () => boolean;
  /** Total time to read past that payload for connection reuse, in milliseconds. */
  drainTimeoutMs?: number;
  /** Throw a provider error, or return to end a deliberately interrupted read quietly. */
  onReadError?: (error: unknown) => void;
  /** Told what the body ends on when that is no event: text with no data line, for example an error page. */
  onUnframedTail?: (tail: string) => void;
}

function cancel(reader: WebReader): void {
  void reader.cancel().catch(() => undefined);
}

/**
 * Take in what follows the answer, for `ms` at most, so that the connection can carry the next request. Neither a
 * stall nor a failed read there concerns the answer.
 */
async function drain(reader: WebReader, ms = 3000): Promise<void> {
  const deadline = performance.now() + ms;
  // The timer ends a read that waits, the clock a body that never stops coming.
  const timer = setTimeout(() => cancel(reader), ms);
  timer.unref?.();
  try {
    while (!(await reader.read()).done && performance.now() < deadline);
  } catch {
    // The connection is gone.
  } finally {
    clearTimeout(timer);
    cancel(reader);
    reader.releaseLock();
  }
}

async function* webChunks(reader: WebReader, { idle, signal, answerComplete, drainTimeoutMs }: SseOptions) {
  const abort = () => {
    cancel(reader);
    reader.releaseLock();
  };
  if (signal?.aborted) {
    abort();
    return;
  }
  signal?.addEventListener('abort', abort, { once: true });
  let open = true;
  try {
    while (!signal?.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // A rejected read has already lost the connection. An idle timeout leaves the read outstanding.
      const read = reader.read().catch((error) => {
        open = false;
        throw error;
      });
      const result = idle
        ? await Promise.race([
            read,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(idle.error()), idle.ms);
            }),
          ]).finally(() => clearTimeout(timer))
        : await read;
      if (signal?.aborted) return;
      if (result.done) {
        open = false;
        return;
      }
      yield result.value;
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    if (!open) reader.releaseLock();
    else if (!signal?.aborted) {
      if (answerComplete?.()) void drain(reader, drainTimeoutMs);
      else abort();
    }
  }
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Whether a line is a whole JSON object. A piece of a longer one can start and end in braces too, so it is parsed. */
function isWholeObject(line: string): boolean {
  const text = line.trim();
  return text.startsWith('{') && text.endsWith('}') && isJson(text);
}

/**
 * Yield the data of each text/event-stream event, its data lines joined with
 * LF. A blank line ends an event, and so does a clean end of the body, for
 * servers that omit the last blank line.
 *
 * A data line that is a whole JSON object, or the `[DONE]` marker, is given as
 * soon as the line ends. Every provider writes its events so. The answer's last
 * piece is then not lost when the connection drops before the blank line, a
 * server that writes one object a line and no blank line at all is still read,
 * and a line cut short does not take the lines after it along.
 *
 * Only newly decoded text is scanned. Keep pieces of a split line until its
 * terminator so a large tool argument is assembled once, regardless of how
 * many reads it took to arrive.
 */
export async function* readSse(
  body: ReadableStream<Uint8Array> | NodeBody,
  options: SseOptions = {},
): AsyncGenerator<string, void, undefined> {
  const reader = 'getReader' in body ? body.getReader() : undefined;
  const chunks = reader ? webChunks(reader, options) : body as NodeBody;
  // Handle the leading BOM once for both byte streams and already decoded Node strings.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const pieces: string[] = [];
  const data: string[] = [];
  const tail: string[] = [];
  /** Whether the current event has had a data line. */
  let framed = false;
  /** Whether the data collected so far ends where JSON lets an object follow: after `[`, `,` or `:`. */
  let expectsObject = false;
  let first = true;
  let afterCR = false;

  /** The data collected so far: one payload, or line by line when a line cut short stands before a whole object. */
  function take(): string[] {
    expectsObject = false;
    const lines = data.splice(0);
    if (lines.length < 2) return lines;
    const payload = lines.join('\n');
    return lines.some(isWholeObject) && !isJson(payload) ? lines : [payload];
  }

  /** What a blank line ends. */
  function endEvent(): string[] {
    framed = false;
    tail.length = 0;
    return take();
  }

  /**
   * Take a line in, and give the payloads that end with it. A proxy may have indented it.
   * @param blankFollows Whether the blank line behind it has come too: the event is given there, unread until then.
   */
  function endOf(line: string, ending: string, blankFollows = false): string[] {
    const field = line.trimStart();
    let value: string | undefined;
    if (field === 'data') value = '';
    else if (field.startsWith('data:')) value = field.slice(field[5] === ' ' ? 6 : 5);
    // Some servers write the end marker with no field name.
    else if (line.trim() === '[DONE]') value = '[DONE]';
    if (value === undefined) {
      if (options.onUnframedTail && !framed) tail.push(line, ending);
      return [];
    }
    framed = true;
    tail.length = 0;
    if (value.trim() === '[DONE]') return [...take(), value];
    // An object after a line that cannot be going on into it stands alone, for example after one a gateway cut short.
    const alone = blankFollows && data.length === 0;
    if (!alone && !expectsObject && isWholeObject(value)) return [...take(), value];
    data.push(value);
    if (value.trim()) expectsObject = /[[,:]$/.test(value.trimEnd());
    return [];
  }

  try {
    for await (const chunk of chunks) {
      const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      if (!text) continue;
      let start = first && text[0] === '\ufeff' ? 1 : 0;
      first = false;

      // CR ends a line immediately. A following LF belongs to that same
      // ending, even when it arrives in the next read.
      if (afterCR && text[0] === '\n') {
        start = 1;
        if (tail.length) tail.push('\n');
      }
      afterCR = text.endsWith('\r');
      for (let i = start; i < text.length; i++) {
        if (text[i] !== '\r' && text[i] !== '\n') continue;
        const end = i;
        if (text[i] === '\r' && text[i + 1] === '\n') i++;
        const part = text.slice(start, end);
        const line = pieces.length ? pieces.join('') + part : part;
        pieces.length = 0;
        const blankFollows = text[i + 1] === '\n' || text[i + 1] === '\r';
        for (const payload of line ? endOf(line, text.slice(end, i + 1), blankFollows) : endEvent()) {
          yield payload;
          if (options.signal?.aborted) return;
        }
        start = i + 1;
      }
      if (start < text.length) pieces.push(text.slice(start));
    }
    if (options.signal?.aborted) return;
    const last = pieces.join('') + decoder.decode();
    if (last) yield* endOf(last, '');
    if (tail.length > 0) options.onUnframedTail?.(tail.join(''));
    yield* take();
  } catch (error: unknown) {
    if (options.signal?.aborted) return;
    if (!options.onReadError) throw error;
    options.onReadError(error);
  } finally {
    if (!reader) {
      const stream = body as NodeBody;
      if (typeof stream.destroy === 'function') stream.destroy();
      else stream.close?.();
    }
  }
}
