/**
 * @file DockerDetector.process.test.ts
 * What a program really receives: a `docker` first on the path writes its arguments down, one a line.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DockerDetector } from '../DockerDetector.js';

let folder: string;
let written: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'docker stub '));
  written = join(folder, 'arguments.txt');
  writeFileSync(join(folder, 'docker'), '#!/bin/sh\nfor argument in "$@"; do printf \'%s\\n\' "$argument"; done >> "$WRITTEN"\n');
  chmodSync(join(folder, 'docker'), 0o755);
  vi.stubEnv('PATH', `${folder}${delimiter}${process.env.PATH ?? ''}`);
  vi.stubEnv('WRITTEN', written);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

it.skipIf(process.platform === 'win32')('gives each value to the program as it is written', () => {
  DockerDetector.pullAndRun({
    name: 'notes "one"',
    image: 'local/notes:latest',
    ports: ['8080:80'],
    volumes: ['/data/shared files:/data'],
    env: { GREETING: "it's $HOME; `date`" },
  });

  expect(readFileSync(written, 'utf8').split('\n').slice(0, -1)).toEqual([
    'pull', 'local/notes:latest',
    'run', '-d', '--name', 'notes "one"', '-p', '8080:80', '-v', '/data/shared files:/data',
    '-e', "GREETING=it's $HOME; `date`", 'local/notes:latest',
  ]);
});
