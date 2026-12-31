import { describe, expect, it } from 'vitest';
import { trimBoth, trimEnd } from '../trimCharacters.js';

describe('character runs at the edges', () => {
  const examples = ['', 'word', 'x!', 'x!!!', '!!x!!y!!', '!!!', '!!open', ' é!! \t', '\r\n字!!', 'a!!\r\n'];

  it.each<[string, RegExp]>([
    ['/', /\/+$/], [' ', / +$/], ['.', /\.+$/], ['=', /=+$/], ['0', /0+$/], ['-', /-+$/],
    ['.,;!?', /[.,;!?]+$/g],
  ])('removes only trailing characters from %j', (chars, pattern) => {
    for (const example of examples) {
      const text = example.replaceAll('!', chars);
      expect(trimEnd(text, chars)).toBe(text.replace(pattern, ''));
    }
  });

  it.each<[string, RegExp]>([
    ['-', /^-+|-+$/g], ['_', /^_+|_+$/g], ["'", /^'+|'+$/g], ['"\'`', /^["'`]+|["'`]+$/g],
  ])('removes characters at both ends from %j', (chars, pattern) => {
    for (const example of examples) {
      const text = example.replaceAll('!', chars);
      expect(trimBoth(text, chars)).toBe(text.replace(pattern, ''));
    }
  });

  it('leaves a long internal run alone', () => {
    const path = 'base' + '/'.repeat(200_000) + 'file';
    const start = performance.now();
    expect(trimEnd(path, '/')).toBe(path);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
