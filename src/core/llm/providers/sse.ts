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
  /** By default release the web reader's lock. Node bodies are always destroyed or closed. */
  close?: (reader: WebReader) => void | Promise<void>;
  /** Throw a provider error, or return to end a deliberately interrupted read quietly. */
  onReadError?: (error: unknown) => void;
  /** Interpret a final unterminated block with no data field, if the server uses one. */
  onUnframedTail?: (tail: string) => string | undefined;
}

async function* webChunks(reader: WebReader, { idle, signal }: SseOptions) {
  while (!signal?.aborted) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = reader.read();
    const result = idle
      ? await Promise.race([
          read,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(idle.error()), idle.ms);
          }),
        ]).finally(() => clearTimeout(timer))
      : await read;
    if (result.done || signal?.aborted) return;
    yield result.value;
  }
}

/** Whether a data line is a whole payload by itself: a JSON object, or the marker a chat stream ends on. */
function isWholePayload(line: string): boolean {
  const text = line.trim();
  if (text === '[DONE]') return true;
  if (!text.startsWith('{') || !text.endsWith('}')) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Yield the data fields of each text/event-stream event, joined with LF.
 * A blank line dispatches the event. For servers that omit the final blank
 * line, a clean end of the body also dispatches the last event.
 *
 * Some servers write one JSON object a line and no blank line at all. A line
 * that is a whole object ends its event when another data line follows it:
 * joined, neither could be read.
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
  let first = true;
  let afterCR = false;

  /** Take a line in. Gives the data of the event before it when that event ended without a blank line. */
  function field(line: string, ending: string): string | undefined {
    const before = data.length === 1 && line.startsWith('data:') && isWholePayload(data[0]!) ? data.pop() : undefined;
    if (line === 'data') data.push('');
    else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
    else if (options.onUnframedTail && !data.length) tail.push(line, ending);
    return before;
  }

  const cancel = () => { void reader?.cancel().catch(() => undefined); };
  options.signal?.addEventListener('abort', cancel, { once: true });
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
        if (line) {
          const before = field(line, text.slice(end, i + 1));
          if (before !== undefined) {
            yield before;
            if (options.signal?.aborted) return;
          }
        } else {
          if (data.length) {
            yield data.join('\n');
            if (options.signal?.aborted) return;
          }
          data.length = 0;
          tail.length = 0;
        }
        start = i + 1;
      }
      if (start < text.length) pieces.push(text.slice(start));
    }
    if (options.signal?.aborted) return;
    const last = pieces.join('') + decoder.decode();
    const before = last ? field(last, '') : undefined;
    if (before !== undefined) yield before;
    if (data.length) yield data.join('\n');
    else if (tail.length) {
      const value = options.onUnframedTail?.(tail.join(''));
      if (value !== undefined) yield value;
    }
  } catch (error: unknown) {
    if (options.signal?.aborted) return;
    if (!options.onReadError) throw error;
    options.onReadError(error);
  } finally {
    options.signal?.removeEventListener('abort', cancel);
    if (reader) {
      if (options.close) await options.close(reader);
      else reader.releaseLock();
    } else {
      const stream = body as NodeBody;
      if (typeof stream.destroy === 'function') stream.destroy();
      else stream.close?.();
    }
  }
}
