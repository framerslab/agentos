/**
 * @fileoverview The built telephony entry reaches the WAVE reader and writer and no audio decoder: a phone capability
 * pack that keeps or plays a call's audio imports `readWavPcm` and `writeWavPcm` from it without `mediabunny`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// The source entry, imported so a change to the entry or what it imports selects this test in the quick checks
// (vitest --changed runs the tests that import a changed file).
import { readWavPcm, writeWavPcm } from '../index.js';

const distRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../dist');
const entry = resolve(distRoot, 'io/channels/telephony/index.js');
const patterns = [
  /^\s*(?:import|export)\s+[\w*{}\s,$]*?\bfrom\s*['"]([^'"]+)['"]/gm,
  /^\s*import\s*['"]([^'"]+)['"]/gm,
  /^(?!\s*(?:\*|\/\/|\/\*))[^\n]*?\bimport\(\s*['"]([^'"]+)['"]\s*\)/gm,
];

describe('the telephony entry', () => {
  it('reaches the WAVE reader and writer and imports no audio decoder', () => {
    expect(existsSync(entry), 'the telephony entry is built before this test').toBe(true);
    const visited = new Set<string>();
    const packages = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const source = readFileSync(file, 'utf8');
      for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
          const specifier = match[1]!;
          if (specifier.startsWith('.')) queue.push(resolve(dirname(file), specifier));
          else packages.add(specifier);
        }
      }
    }
    const reached = [...visited].map((file) => relative(distRoot, file).split(sep).join('/'));
    expect(reached).toContain('io/hearing/pieces/wav.js');
    expect(reached).not.toContain('io/hearing/pieces/read.js');
    expect([...packages].filter((name) => name === 'mediabunny' || name.startsWith('mediabunny/'))).toEqual([]);
    // The source entry and the built one name both functions in their re-export of the WAVE module.
    expect(typeof readWavPcm).toBe('function');
    expect(typeof writeWavPcm).toBe('function');
    expect(readFileSync(entry, 'utf8')).toMatch(/export\s*\{[^}]*\breadWavPcm\b[^}]*\bwriteWavPcm\b[^}]*\}\s*from\s*['"][^'"]*hearing\/pieces\/wav\.js['"]/);
  });
});
