/**
 * fitMemoryRecallBlock's invariants: every block it returns counts at most its budget on the string sent, keeps the
 * recall's order, and never loses a record that fits for a catalog entry that does not.
 */
import { describe, expect, it } from 'vitest';
import { fitMemoryRecallBlock, memoryRecallBlockTokens, renderMemoryRecallBlock, type MemoryRecallItem } from '../memoryDataBlock';

const item = (i: number, words = 12): MemoryRecallItem => ({
  speaker: 'user',
  when: `${i} days ago`,
  text: Array.from({ length: words }, (_, j) => `word${i}x${j}`).join(' '),
});
const entry = (i: number, words = 20) => ({ id: `notes/page-${i}`, summary: Array.from({ length: words }, (_, j) => `topic${j}`).join(' ') });

describe('fitMemoryRecallBlock', () => {
  it.each([60, 90, 150, 400, 2000])('holds the block to a budget of %i on the string sent, in the recall\'s order', (budget) => {
    const items = Array.from({ length: 40 }, (_, i) => item(i));
    const fitted = fitMemoryRecallBlock(items, [], budget, 2000);
    expect(fitted.block).toBeDefined();
    expect(fitted.block).toBe(renderMemoryRecallBlock(fitted.items, fitted.catalog));
    expect(memoryRecallBlockTokens(fitted.block!)).toBeLessThanOrEqual(budget);
    expect(fitted.tokens).toBe(memoryRecallBlockTokens(fitted.block!));
    expect(fitted.budget).toBe(budget);
    if (!fitted.textCut) expect(fitted.items).toEqual(items.slice(0, fitted.items.length));
    expect(fitted.itemsDropped).toBe(items.length - fitted.items.length);
  });

  it('counts one token for each data mark beside the characters', () => {
    const block = renderMemoryRecallBlock([{ text: 'a b c d' }]);
    expect(memoryRecallBlockTokens(block)).toBe(Math.ceil(block.length / 4) + 3);
  });

  it('keeps a record that fits by leaving out catalog entries that crowd it out', () => {
    const items = [item(0, 6), item(1, 6)];
    const catalog = Array.from({ length: 6 }, (_, i) => entry(i));
    const withOne = memoryRecallBlockTokens(renderMemoryRecallBlock(items.slice(0, 1), catalog.slice(0, 1)));
    const fitted = fitMemoryRecallBlock(items, catalog, withOne, 2000);
    expect(fitted.items.length).toBeGreaterThanOrEqual(1);
    expect(fitted.items[0]).toEqual(items[0]);
    expect(fitted.catalog).toEqual(catalog.slice(0, fitted.catalog.length));
    expect(fitted.catalog.length).toBeGreaterThanOrEqual(1);
    expect(fitted.catalog.length).toBeLessThan(catalog.length);
    expect(fitted.tokens).toBeLessThanOrEqual(withOne);
  });

  it('sends no block for a budget of 0, or one smaller than the block\'s frame, and counts what it left out', () => {
    const items = [item(0)];
    for (const budget of [0, 5]) {
      const fitted = fitMemoryRecallBlock(items, [], budget, 2000);
      expect(fitted.block).toBeUndefined();
      expect(fitted).toMatchObject({ items: [], itemsDropped: 1, budget });
    }
  });

  it('bounds its searches by the text as rendered, so a record padded with whitespace still fits whole', () => {
    const padded: MemoryRecallItem = { text: `alpha${' '.repeat(1000)}omega` };
    const tail: MemoryRecallItem = { text: 'tail' };
    const fitted = fitMemoryRecallBlock([padded, tail], [], 100, 2000);
    expect(fitted.items).toEqual([padded, tail]);
    expect(fitted.textCut).toBe(false);
    const catalogOnly = fitMemoryRecallBlock([], [{ id: 'notes/a', summary: `alpha${' '.repeat(1000)}omega` }], 100, 2000);
    expect(catalogOnly.catalog).toHaveLength(1);
  });

  it('reads a budget that is not a number as the fallback', () => {
    const fitted = fitMemoryRecallBlock([item(0)], [], Number.NaN, 2000);
    expect(fitted.budget).toBe(2000);
    expect(fitted.items).toHaveLength(1);
  });
});
