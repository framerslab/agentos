import { describe, expect, it } from 'vitest';
import { isLikelyCodeBlock, partitionCodeAndProse } from '../interfaces.js';

describe('code fences in prose', () => {
  it.each([
    '', 'words', '```js\nx```', '```a``` then ```a```', '``````nested``````',
    '```open', ' ```ts-2\r\né\r\n``` ', 'function f', '`````',
  ])('partitions %j', (text) => {
    const fenced = /```[a-zA-Z0-9_-]*[\s\S]*?```/.test(text);
    expect(isLikelyCodeBlock(text)).toBe(fenced || /class\s+\w+|function\s+\w+|=>/.test(text));
    const codeBlocks = text.match(/```[\s\S]*?```/g) ?? [];
    let prose = text;
    codeBlocks.forEach((block, i) => { prose = prose.replace(block, '@@CODE_BLOCK_' + i + '@@'); });
    expect(partitionCodeAndProse(text)).toEqual({ codeBlocks, prose });
  });

  it('takes many blocks out of a long text', () => {
    const start = performance.now();
    const { codeBlocks, prose } = partitionCodeAndProse('```x``` '.repeat(30_000));
    expect(codeBlocks).toHaveLength(30_000);
    expect(prose.endsWith('@@CODE_BLOCK_29999@@ ')).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('stops after an unfinished language label', () => {
    const text = '```' + 'a'.repeat(200_000);
    const start = performance.now();
    expect(isLikelyCodeBlock(text)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
