import { describe, it, expect } from 'vitest';
import { parseToolCalls } from '../parser';

describe('parseToolCalls', () => {
  it('extracts a single tool call and strips it from text', () => {
    const out = parseToolCalls('Let me check.\n<tool_call>{"name":"recall_messages","arguments":{"query":"beach"}}</tool_call>');
    expect(out.calls).toEqual([{ name: 'recall_messages', arguments: { query: 'beach' } }]);
    expect(out.cleanedText).toBe('Let me check.');
    expect(out.parseErrors).toEqual([]);
  });

  it('extracts multiple tool calls in order', () => {
    const out = parseToolCalls(
      '<tool_call>{"name":"a","arguments":{}}</tool_call><tool_call>{"name":"b","arguments":{"x":1}}</tool_call>'
    );
    expect(out.calls.map((c) => c.name)).toEqual(['a', 'b']);
    expect(out.calls[1].arguments).toEqual({ x: 1 });
  });

  it('returns no calls for plain prose', () => {
    const out = parseToolCalls('Just a normal answer.');
    expect(out.calls).toEqual([]);
    expect(out.cleanedText).toBe('Just a normal answer.');
  });

  it('records a parse error for malformed JSON without throwing', () => {
    const out = parseToolCalls('<tool_call>{"name":"a", oops}</tool_call>');
    expect(out.calls).toEqual([]);
    expect(out.parseErrors).toHaveLength(1);
    expect(out.parseErrors[0].raw).toContain('oops');
  });

  it('records a parse error when name is missing', () => {
    const out = parseToolCalls('<tool_call>{"arguments":{}}</tool_call>');
    expect(out.calls).toEqual([]);
    expect(out.parseErrors[0].message).toMatch(/name/i);
  });

  it('defaults arguments to {} when omitted', () => {
    const out = parseToolCalls('<tool_call>{"name":"ping"}</tool_call>');
    expect(out.calls).toEqual([{ name: 'ping', arguments: {} }]);
  });

  it('also strips stray tool_response tags from cleaned text', () => {
    const out = parseToolCalls('answer <tool_response>{"x":1}</tool_response>');
    expect(out.cleanedText).toBe('answer');
  });
});

it.each([
  '', 'text', '<tool_call>{"name":"ok"}</tool_call>', '<tool_response>one</tool_response>',
  'a<tool_call>one</tool_call>b<tool_call>two</tool_call>c',
  '<tool_call><tool_call>nested</tool_call></tool_call>',
  '<tool_response><tool_call>bad</tool_call></tool_response><tool_response>2</tool_response>',
  '<tool_response>outer<tool_response>inner</tool_response>tail</tool_response>',
  '<tool_call>open<tool_response>', ' <tool_call> \r\né\t </tool_call>\r\n<tool_response>中文</tool_response> ',
  '<tool_call>  </tool_call>', '<tool_res<tool_call>bad</tool_call>ponse>x</tool_response>',
])('reads calls before removing responses in %j', (text) => {
  const call = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
  const response = /<tool_response>[\s\S]*?<\/tool_response>/g;
  const payloads = Array.from(text.matchAll(call), (m) => m[1]);
  const result = parseToolCalls(text);
  expect(result.cleanedText).toBe(text.replace(call, '').replace(response, '').trim());
  expect(result.parseErrors.map((error) => error.raw)).toEqual(payloads.filter((raw) => !raw.startsWith('{')));
  expect(result.calls.map((item) => item.name)).toEqual(payloads.filter((raw) => raw.startsWith('{')).map((raw) => JSON.parse(raw).name));
});

it('keeps unfinished tool calls and responses', () => {
  const text = '<tool_call><tool_response>'.repeat(8000);
  const start = performance.now();
  expect(parseToolCalls(text).cleanedText).toBe(text);
  expect(performance.now() - start).toBeLessThan(1000);
});
