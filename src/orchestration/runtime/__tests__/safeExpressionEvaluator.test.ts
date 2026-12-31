import { expect, it } from 'vitest';
import { safeEvaluateExpression } from '../safeExpressionEvaluator.js';

it.each([
  ['true ? yes : no', 'yes'],
  ['false?yes:no', 'no'],
  ['  true ? café : 中文  ', 'café'],
  ['false ? a : b : c', 'b : c'],
  ['true ? a ? b : c : d', 'a ? b'],
  ['scratch.count > 1\r\n  ? many\r\n  : one', 'many'],
  ['scratch.count > 5 ||\n  scratch.count === 0 ? off : on', 'on'],
  ['true ? open', 'true ? open'],
  ['true ? : z', 'true ? : z'],
  ['true ? x :', 'true ? x :'],
  ['plain', 'plain'],
])('reads %j as %j', (text, expected) => {
  expect(safeEvaluateExpression(text, { scratch: { count: 2 } })).toBe(expected);
});

it('reads a long expression without a branch separator', () => {
  const text = 'x?'.repeat(100_000);
  const start = performance.now();
  expect(safeEvaluateExpression(text, {})).toBe(text);
  expect(performance.now() - start).toBeLessThan(1000);
});
