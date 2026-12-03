/**
 * Which prompt engines a GMI can place its memory block on by `memory.recall.layout`: a layout other than `'note'` needs
 * an engine that reads the block on its own (`acceptsMemoryContextText`) and places it by layout (`acceptsMemoryLayout`);
 * an engine with either flag alone would send the block in the application note whatever the layout said.
 */
import { describe, expect, it } from 'vitest';
import * as gmi from '../GMI';

type Engine = { acceptsMemoryContextText?: boolean; acceptsMemoryLayout?: boolean };
const problemOf = (engine: Engine, layout: string): string | undefined =>
  ((gmi as unknown as Record<string, unknown>).memoryLayoutEngineProblem as (engine: Engine, layout: string) => string | undefined)(engine, layout);

describe('memoryLayoutEngineProblem', () => {
  it("takes 'note' on any engine", () => {
    for (const engine of [{}, { acceptsMemoryContextText: true }, { acceptsMemoryLayout: true }, { acceptsMemoryContextText: true, acceptsMemoryLayout: true }]) {
      expect(problemOf(engine, 'note')).toBeUndefined();
    }
  });

  it.each(['split', 'records', 'records-dated'])("takes '%s' only on an engine that reads the block apart and places it by layout", (layout) => {
    expect(problemOf({ acceptsMemoryContextText: true, acceptsMemoryLayout: true }, layout)).toBeUndefined();
    for (const engine of [{}, { acceptsMemoryContextText: true }, { acceptsMemoryLayout: true }]) {
      const problem = problemOf(engine, layout);
      expect(problem, JSON.stringify(engine)).toContain('memory.recall.layout');
      expect(problem).toContain(layout);
    }
  });
});
