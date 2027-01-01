import { describe, expect, it } from 'vitest';
import { withoutPeople } from '../withoutPeople.js';

const hidden = '[address, number or id]';

describe("a channel's error without the people it writes to", () => {
  it.each([
    ['No route to +1 (415) 555.1212.', `No route to ${hidden}.`],
    ['ana@example.org refused the message', `${hidden} refused the message`],
    ['User 5f0c9a52-7b1e-4c43-9d0a-1f2e3d4c5b6a left', `User ${hidden} left`],
    ['HTTP 404 after 3 tries', 'HTTP 404 after 3 tries'],
  ])('%s', (text, shown) => { expect(withoutPeople(text)).toBe(shown); });

  it('reads a long text in one pass', () => {
    const text = 'a'.repeat(200_000);
    const start = performance.now();
    expect(withoutPeople(text)).toBe(text);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
