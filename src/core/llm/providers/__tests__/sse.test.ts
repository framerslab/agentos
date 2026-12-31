import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readSse } from '../sse';

const bytes = (text: string) => new TextEncoder().encode(text);
const symbol = bytes('🌊');
const cases: [string, (string | Uint8Array)[], string[]][] = [
  ['LF', ['data: one\n\ndata: two\n\n'], ['one', 'two']],
  ['CRLF', ['data: one\r\n\r\ndata: two\r\n\r\n'], ['one', 'two']],
  ['CR', ['data: one\r\rdata: two\r\r'], ['one', 'two']],
  ['split CRLF', ['data: a\r', '\ndata: b\r', '\n\r', '\ndata: c\n\n'], ['a\nb', 'c']],
  ['no space', ['da', 'ta:', '{"text":"hello"}\n\n'], ['{"text":"hello"}']],
  ['two spaces and trailing whitespace', ['data:  a \t\n\n'], [' a \t']],
  ['tab after colon', ['data:\tx:y\n\n'], ['\tx:y']],
  ['multiple data lines', ['data: one\ndata:\ndata\ndata: four\n\n'], ['one\n\n\nfour']],
  ['comments and fields', [': OPENROUTER PROCESSING\n\nevent: delta\nid: 4\ndata: a\n: ping\ndata:b\n\n'], ['a\nb']],
  ['no data field', ['\nretry: 1000\nData: a\nmydata: b\n\n: keep-alive'], []],
  ['a data line a proxy indented', [' data: {"a":1}\n\n'], ['{"a":1}']],
  ['a line of something else beside an object', ['data: ping\ndata: {"a":1}\n\n'], ['ping', '{"a":1}']],
  ['an end marker with no field name', ['data: {"a":1}\n\n[DONE]\r\n\r\n'], ['{"a":1}', '[DONE]']],
  ['split BOM', [Uint8Array.of(0xef), Uint8Array.of(0xbb, 0xbf), 'data: first\n\n'], ['first']],
  ['EOF inside a line', ['event: end\ndata: one\ndata: tw', 'o'], ['one\ntwo']],
  ['EOF after one line ending', ['data: last\r\n'], ['last']],
  ['one JSON object a line and no blank line', ['data: {"a":1}\ndata: {"b":2}\n', 'data: [DONE]\n'], ['{"a":1}', '{"b":2}', '[DONE]']],
  ['the same, cut by EOF', ['data:{"a":1}\r\ndata:{"b":2}'], ['{"a":1}', '{"b":2}']],
  ['one JSON object over several lines', ['data: {\ndata: "a":\ndata: {"b": 1}\ndata: }\n\n'], ['{\n"a":\n{"b": 1}\n}']],
  ['empty body', [], []],
  ['split four-byte character', ['data: ', symbol.subarray(0, 2), symbol.subarray(2), '\n\n'], ['🌊']],
];

function webBody(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index === chunks.length) controller.close();
      else controller.enqueue(chunks[index++]);
    },
  });
}

async function collect(body: ReadableStream<Uint8Array> | NodeJS.ReadableStream): Promise<string[]> {
  const events: string[] = [];
  for await (const data of readSse(body)) events.push(data);
  return events;
}

describe('server-sent event data', () => {
  it.each(cases)('%s on web and Node streams', async (_name, parts, expected) => {
    const chunks = parts.map((part) => typeof part === 'string' ? bytes(part) : part);
    expect(await collect(webBody(chunks))).toEqual(expected);
    expect(await collect(Readable.from(chunks))).toEqual(expected);
  });

  it('gives a whole object as its line ends, so a connection that drops before the blank line loses nothing', async () => {
    const parts = [bytes('data: {"a":1}\n'), bytes(': ping\n')];
    const web = new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = parts.shift();
        if (part) controller.enqueue(part);
        else controller.error(new TypeError('terminated'));
      },
    });
    const given: string[] = [];
    await expect((async () => {
      for await (const data of readSse(web)) given.push(data);
    })()).rejects.toThrow('terminated');
    expect(given).toEqual(['{"a":1}']);
  });

  it('tells what a body with no events ends on', async () => {
    const tails: string[] = [];
    const given: string[] = [];
    for await (const data of readSse(webBody([bytes('<html>\nBad gateway\n')]), { onUnframedTail: (tail) => tails.push(tail) })) given.push(data);
    expect(given).toEqual([]);
    expect(tails).toEqual(['<html>\nBad gateway\n']);
  });

  it('assembles a two-megabyte line from small reads', async () => {
    const piece = 'x'.repeat(128);
    const count = 16_384;
    const chunks = [bytes('data: '), ...Array<Uint8Array>(count).fill(bytes(piece)), bytes('\n\n')];
    expect(await collect(webBody(chunks))).toEqual([piece.repeat(count)]);
  });

  it('accepts a Node stream that already supplies text', async () => {
    const body = Readable.from(['\ufeffdata: \ud83c', '\udf0a\n\n']);
    expect(await collect(body)).toEqual(['🌊']);
  });

  it('keeps many events from one read in order', async () => {
    const expected = Array.from({ length: 20_000 }, (_, i) => String(i));
    const body = expected.map((value) => `data:${value}\n\n`).join('');
    expect(await collect(Readable.from([body]))).toEqual(expected);
  });
});
