import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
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
  ['a line cut short before an error', ['data: {"text":"hel\ndata: {"error":1}\n\n'], ['{"text":"hel', '{"error":1}']],
  ['a line cut short before the end marker', ['data: {"text":"hel\ndata: [DONE]\n'], ['{"text":"hel', '[DONE]']],
  ['a line cut short after a comma', ['data: {"text":"hel",\ndata: {"error":1}\n\ndata: [DONE]\n\n'], ['{"text":"hel",', '{"error":1}', '[DONE]']],
  ['the same with no blank line', ['data: {"a":\ndata: {"b":1}\ndata: {"c":2}\n'], ['{"a":', '{"b":1}', '{"c":2}']],
  ['an empty data line inside an object', ['data: {"a":[\ndata:\ndata: {"b":1}\ndata: ]}\n\n'], ['{"a":[\n\n{"b":1}\n]}']],
  ['a list of objects', ['data: [\ndata: {"a":1},\ndata: {"b":2}\ndata: ]\n\n'], ['[\n{"a":1},\n{"b":2}\n]']],
  ['a piece of an object that ends in a brace', ['data: {"a":[{"b":1}\ndata: ]}\n\n'], ['{"a":[{"b":1}\n]}']],
  ['whole objects inside a list', ['data: {"a":[\ndata: {"b":1},\ndata: {"c":2}\ndata: ]}\n\n'], ['{"a":[\n{"b":1},\n{"c":2}\n]}']],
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
    expect(web.locked).toBe(false);
  });

  it('parses nothing of an event that came whole', async () => {
    const parse = vi.spyOn(JSON, 'parse');
    const events = Array.from({ length: 50 }, (_, i) => JSON.stringify({ i }));
    const read = await collect(webBody(events.map((event) => bytes(`data: ${event}\n\n`))));
    const parsed = parse.mock.calls.filter(([text]) => events.includes(text)).length;
    parse.mockRestore();
    expect(read).toEqual(events);
    expect(parsed).toBe(0);
  });

  it('stops taking in a body that never stops coming after the end of the answer', async () => {
    let stopped: (at: number) => void;
    const end = new Promise<number>((resolve) => { stopped = resolve; });
    const web = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(bytes('data: [DONE]\n')); },
      cancel() { stopped(performance.now()); },
    });
    const events = readSse(web, { answerComplete: () => true, drainTimeoutMs: 50 });
    expect((await events.next()).value).toBe('[DONE]');
    const left = performance.now();
    await events.return();
    expect(await end - left).toBeGreaterThanOrEqual(45);
  });

  it.each([
    ['a body with no events', '<html>\nBad gateway\n', [], ['<html>\nBad gateway\n']],
    ['an event with a comment after its data', 'data: {"a":1}\n: ping\n', ['{"a":1}'], []],
  ])('tells the unframed end of %s', async (_name, body, expected, expectedTails) => {
    const tails: string[] = [];
    const given: string[] = [];
    for await (const data of readSse(webBody([bytes(body)]), { onUnframedTail: (tail) => tails.push(tail) })) given.push(data);
    expect(given).toEqual(expected);
    expect(tails).toEqual(expectedTails);
  });

  it('assembles a four-megabyte line from small reads without scanning it again at each', async () => {
    const piece = 'x'.repeat(64);
    const count = 65_536;
    const chunks = [bytes('data: '), ...Array<Uint8Array>(count).fill(bytes(piece)), bytes('\n\n')];
    const started = performance.now();
    expect(await collect(webBody(chunks))).toEqual([piece.repeat(count)]);
    // A reader that scans the whole line at every read needs well over ten seconds.
    expect(performance.now() - started).toBeLessThan(5_000);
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
