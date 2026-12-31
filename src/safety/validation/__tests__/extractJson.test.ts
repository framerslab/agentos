import { bracedText, multilineFence, withoutThinking } from '../jsonText.js';
import { describe, it, expect } from 'vitest';
import { extractJson } from '../extractJson.js';

describe('extractJson', () => {
  it('returns raw JSON string when input is valid JSON object', () => {
    const input = '{"type":"semantic","content":"fact"}';
    expect(extractJson(input)).toBe(input);
  });

  it('returns raw JSON string when input is valid JSON array', () => {
    const input = '[{"a":1},{"b":2}]';
    expect(extractJson(input)).toBe(input);
  });

  it('extracts JSON from markdown fenced block with json tag', () => {
    const input = 'Here is the result:\n```json\n{"type":"semantic"}\n```\nDone.';
    expect(extractJson(input)).toBe('{"type":"semantic"}');
  });

  it('extracts JSON from markdown fenced block without tag', () => {
    const input = '```\n{"key":"value"}\n```';
    expect(extractJson(input)).toBe('{"key":"value"}');
  });

  it('strips <thinking> blocks before extraction', () => {
    const input = '<thinking>Let me reason about this.</thinking>\n{"type":"episodic","content":"event"}';
    expect(extractJson(input)).toBe('{"type":"episodic","content":"event"}');
  });

  it('extracts first JSON object via brace matching', () => {
    const input = 'Some preamble text {"type":"semantic","content":"a fact"} and trailing text';
    expect(extractJson(input)).toBe('{"type":"semantic","content":"a fact"}');
  });

  it('extracts first JSON array via bracket matching', () => {
    const input = 'Results: [{"a":1},{"b":2}] done';
    expect(extractJson(input)).toBe('[{"a":1},{"b":2}]');
  });

  it('handles nested objects in brace extraction', () => {
    const input = 'Result: {"outer":{"inner":"value"},"list":[1,2]}';
    expect(extractJson(input)).toBe('{"outer":{"inner":"value"},"list":[1,2]}');
  });

  it('parses JSONL (multiple JSON objects on separate lines) as array', () => {
    const input = '{"type":"a","content":"1"}\n{"type":"b","content":"2"}';
    const result = extractJson(input);
    expect(result).not.toBeNull();
    const parsed = JSON.parse(result!);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].type).toBe('a');
    expect(parsed[1].type).toBe('b');
  });

  it('returns null for completely malformed input', () => {
    expect(extractJson('This is just plain text with no JSON')).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(extractJson('')).toBeNull();
  });

  it('handles strings with escaped quotes inside JSON', () => {
    const input = '{"content":"She said \\"hello\\""}';
    expect(extractJson(input)).toBe(input);
  });
});

describe('JSON in surrounding text', () => {
  it.each([
    '', 'plain', '{}', '} before {', ' {one} {two} ', '{{inner}}', '{open', '\r\n{中文\r\n}\t',
  ])('takes the first opening brace through the last closing brace in %j', (text) => {
    expect(bracedText(text)).toBe(text.match(/\{[\s\S]*\}/)?.[0] ?? null);
  });

  it('stops after a run of unmatched braces', () => {
    const text = '{'.repeat(200_000);
    const start = performance.now();
    expect(bracedText(text)).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it.each([
    '', 'plain', '```json\n1\n```', '```\na\n``` ```\nb\n```', '```\n```\nnested\n```',
    '```json\nopen', '```json  \r\n "é" \r\n \t```', '```inline```', '```\n```', '```\n \n```',
    '```\n\n```\n2\n```', '````json\n1```\n```', '```\n\n   \n  1\n\n```',
  ])('reads a fence with line breaks in %j', (text) => {
    const match = text.match(/```(?:json)?\s*\n([\s\S]*?)\n\s*```/);
    expect(multilineFence(text)).toBe(match?.[1].trim() || null);
  });

  it.each([
    '', 'plain', '<thinking>1</thinking>2', '<thinking>1</thinking>a<THINKING>b</Thinking>',
    '<thinking>outer<thinking>inner</thinking>end</thinking>', '<thinking>open',
    ' \t<thinking>\r\né</thinking> 中文 ', '<THINKING>1</THINKING>',
  ])('drops complete thinking spans in %j', (text) => {
    expect(withoutThinking(text)).toBe(text.replace(/<thinking>[\s\S]*?<\/thinking>/gi, ''));
  });

  it('leaves long unfinished blocks alone', () => {
    const tags = '<thinking>'.repeat(20_000);
    const fences = '```' + '\n'.repeat(200_000) + 'x';
    const start = performance.now();
    expect(extractJson(tags)).toBeNull();
    expect(extractJson(fences)).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

it('does not reinterpret tag fragments joined by removing a block', () => {
  const text = '<think<thinking>x</thinking>ing>{"a":1}</thinking>{"b":2}';
  expect(extractJson(text)).toBe('{"a":1}');
});
