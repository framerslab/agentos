import { expect, it } from 'vitest';
import { ChunkingEngine } from '../ChunkingEngine.js';

const engine = new ChunkingEngine();

it.each([
  '', 'plain', '# Title', '## One\nbody\n# Two', '# Parent\n## Child', '#', '####### too deep',
  ' # indented', '#   \r\n  é \r\n## 中文\r\n', '#  ', '# \n', '# \n\n## next', '# A\u2028## B',
])('reads heading text and levels in %j', async (content) => {
  const expected = Array.from(content.matchAll(/^(#{1,6})\s+(.+)$/gm), (m) => [m[2].trim(), m[1].length]);
  const chunks = await engine.chunk(content, { strategy: 'hierarchical' });
  expect(chunks.filter((c) => c.heading !== undefined).map((c) => [c.heading, c.metadata?.headingLevel])).toEqual(expected);
});

it('reads a long gap after a heading marker', async () => {
  const text = '#' + ' '.repeat(200_000) + 'Title';
  const start = performance.now();
  const chunks = await engine.chunk(text, { strategy: 'hierarchical' });
  expect(chunks[0].heading).toBe('Title');
  expect(performance.now() - start).toBeLessThan(1000);
});

it.each([
  '', 'plain', '# Title', '## Two', '###### Child', '#', '#  ', '# \té ', '# A\r\n', '# A\u2028B',
])('reads a single Markdown line in an anchored passage in %j', async (text) => {
  const line = text.split('\n')[0].replace(/\r$/, '');
  const match = /^(#{1,6})\s+(.+)$/.exec(line);
  const chunks = await engine.chunk(text, { strategy: 'anchored', markdown: true });
  expect(chunks[0]?.heading).toBe(match?.[2].trim());
  expect(chunks[0]?.metadata?.headingLevel).toBe(match?.[1].length);
});

it('reads a long gap before a line with an internal line separator', async () => {
  const text = '#' + ' '.repeat(200_000) + 'a\u2028b';
  const start = performance.now();
  const chunks = await engine.chunk(text, { strategy: 'anchored', markdown: true, chunkSize: text.length });
  expect(chunks[0].heading).toBeUndefined();
  expect(performance.now() - start).toBeLessThan(1000);
});
