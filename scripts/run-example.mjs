#!/usr/bin/env node
/**
 * `pnpm example <name> [args...]` runs one example from a clone of this repository.
 *
 * - `<name>` is the file's path under `examples/` without its extension:
 *   `agency-graph`, `mars-genesis/mars-genesis-visionary`.
 * - The examples import the package's build: `../dist`, or the package's own name
 *   through its `exports` map, which points into `dist/`. When `dist/index.js` is
 *   missing, the runner builds first with `pnpm run build`. (`pnpm install` builds
 *   too, through the package's `prepare` script.) After a change under `src/`, run
 *   `pnpm run build` again.
 * - A `.mjs` example runs with Node; a `.ts` example runs with Node and tsx.
 * - An integration sample (the files under `examples/voice-platform`) exports a
 *   `run(options)` function for a host to call. The runner names it as one and
 *   exits with code 2 without running it.
 * - With no name, the runner lists the examples it runs and the integration samples.
 *
 * The runner exits with the example's exit code.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const examplesDir = path.join(root, 'examples');

/** Directories under examples/ that hold integration samples, and the guide that shows a host calling them. */
const INTEGRATION_SAMPLES = { 'voice-platform': 'docs/features/VOICE_PLATFORM.md' };

const EXAMPLE_FILE = /\.(mjs|ts)$/;

/** Every example the runner knows: `.mjs` files in examples/ and `.mjs` or `.ts` files one directory down. */
function listExamples() {
  const runnable = [];
  const samples = [];
  for (const entry of readdirSync(examplesDir).sort()) {
    const full = path.join(examplesDir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'lib') continue; // helpers the examples import
      for (const file of readdirSync(full).sort()) {
        if (!EXAMPLE_FILE.test(file) || !statSync(path.join(full, file)).isFile()) continue;
        const name = `${entry}/${file.replace(EXAMPLE_FILE, '')}`;
        (Object.hasOwn(INTEGRATION_SAMPLES, entry) ? samples : runnable).push(name);
      }
    } else if (entry.endsWith('.mjs')) {
      runnable.push(entry.replace(EXAMPLE_FILE, ''));
    }
  }
  return { runnable, samples };
}

/** The example file `name` names, or undefined. A name that leaves examples/ names nothing. */
function resolveExample(name) {
  const clean = name.replace(/\\/g, '/').replace(/^(\.\/)?examples\//, '').replace(EXAMPLE_FILE, '');
  for (const ext of ['.mjs', '.ts']) {
    const file = path.join(examplesDir, clean + ext);
    if (file.startsWith(examplesDir + path.sep) && existsSync(file) && statSync(file).isFile()) {
      return { name: path.relative(examplesDir, file).replace(/\\/g, '/').replace(EXAMPLE_FILE, ''), file };
    }
  }
  return undefined;
}

/** The command that runs pnpm with `args`: the pnpm running this script when there is one, else `pnpm` on the PATH. */
function pnpmCommand(args) {
  const execpath = process.env.npm_execpath;
  if (execpath && /pnpm/i.test(path.basename(execpath))) {
    return /\.[cm]?js$/.test(execpath) ? [process.execPath, [execpath, ...args]] : [execpath, args];
  }
  return ['pnpm', args];
}

const [name, ...exampleArgs] = process.argv.slice(2);

if (!name || name === '--list') {
  const { runnable, samples } = listExamples();
  console.log('Examples (pnpm example <name>):');
  for (const example of runnable) console.log(`  ${example}`);
  console.log('\nIntegration samples (each exports run(options) for a host to call):');
  for (const sample of samples) console.log(`  examples/${sample}.ts`);
  process.exit(0);
}

const example = resolveExample(name);
if (!example) {
  console.error(`No example named "${name}" under examples/. Run \`pnpm example\` to list them.`);
  process.exit(2);
}

const directory = example.name.split('/')[0];
if (example.name.includes('/') && Object.hasOwn(INTEGRATION_SAMPLES, directory)) {
  console.error(
    `examples/${example.name} is an integration sample: it exports a run(options) function for a host to call ` +
      `with its own connector, lookup and endpoint, and has nothing to run on its own. ` +
      `${INTEGRATION_SAMPLES[directory]} shows a host calling it.`,
  );
  process.exit(2);
}

if (!existsSync(path.join(root, 'dist', 'index.js'))) {
  console.error('The package is not built (dist/index.js is missing): building it with `pnpm run build` first.');
  const [command, args] = pnpmCommand(['run', 'build']);
  const build = spawnSync(command, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' && command === 'pnpm' });
  if (build.error || build.status !== 0) {
    console.error(`The build failed${build.error ? `: ${build.error.message}` : ''}; the example did not run.`);
    process.exit(build.status || 1);
  }
}

const nodeArgs = example.file.endsWith('.ts') ? ['--import', 'tsx', example.file, ...exampleArgs] : [example.file, ...exampleArgs];
const child = spawnSync(process.execPath, nodeArgs, { cwd: root, stdio: 'inherit' });
if (child.error) {
  console.error(`examples/${example.name} could not start: ${child.error.message}`);
  process.exit(1);
}
process.exit(child.status ?? 1);
