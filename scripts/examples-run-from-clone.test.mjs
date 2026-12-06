/**
 * The examples README.md links, followed as the README and the examples guide
 * (docs/getting-started/EXAMPLES.md) say to follow them from a clone. It runs after
 * `pnpm run build`:
 *
 * - every example the README links is a script `pnpm example <name>` runs, or an
 *   integration sample the guide lists under "Integration samples";
 * - every script's header names its one command (`pnpm example <name>`) and what it
 *   needs (a `Needs:` line), and every file that imports the package's build says so;
 * - every import of the package (`@framers/agentos`, its subpaths, `../dist`) in each
 *   linked file, and in the local files it imports, resolves to a built file;
 * - each script whose `Needs:` line names an API key, run through `pnpm example` with
 *   no provider key in the environment, stops with exit code 2 and names the variable;
 * - each script that needs no key and no network runs through `pnpm example` and exits 0;
 * - a key a script needs beside its provider's (OpenAI for high-level-api's pinned and image
 *   steps, Serper for Mars Genesis with --live) stops it the same way when it is missing.
 *
 * No test here calls a model or the network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const examplesDir = path.join(root, 'examples');
const distDir = path.join(root, 'dist');
const runner = path.join(root, 'scripts', 'run-example.mjs');
const PACKAGE_NAME = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).name;

/** Directories under examples/ whose files are integration samples, not scripts. */
const SAMPLE_DIRS = new Set(['voice-platform']);

/** The `examples/...` paths README.md links, as repository-relative paths. */
function readmeExampleLinks() {
  const readme = readFileSync(path.join(root, 'README.md'), 'utf8');
  const links = new Set();
  for (const match of readme.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1].split('#')[0];
    const at = target.search(/(^|\/)examples\//);
    if (at < 0) continue;
    // A link into the repository: relative, or a GitHub blob or tree URL of this repository.
    if (/^https?:/.test(target) && !/github\.com\/framerslab\/agentos\/(blob|tree)\/[^/]+\/examples\//.test(target)) continue;
    const rel = target.slice(target.indexOf('examples/')).replace(/\/+$/, '');
    // A link to the examples directory as a whole points at the listing, not at an example.
    if (rel !== 'examples') links.add(rel);
  }
  return [...links].sort();
}

/** The example files a link names: the file itself, or a linked directory's top-level `.mjs` and `.ts` files. */
function filesOf(link) {
  const full = path.join(root, link);
  assert.ok(existsSync(full), `README.md links ${link}, which does not exist`);
  if (!statSync(full).isDirectory()) return [link];
  return readdirSync(full)
    .filter((file) => /\.(mjs|ts)$/.test(file) && statSync(path.join(full, file)).isFile())
    .sort()
    .map((file) => `${link}/${file}`);
}

/** The name `pnpm example` takes for an example file: its path under examples/ without the extension. */
const exampleName = (file) => file.replace(/^examples\//, '').replace(/\.(mjs|ts)$/, '');

const isSample = (file) => SAMPLE_DIRS.has(exampleName(file).split('/')[0]) && exampleName(file).includes('/');

/** The leading comment block of a file: its first lines up to the first import. */
function headerOf(text) {
  const firstImport = text.search(/^import\s/m);
  return firstImport < 0 ? text : text.slice(0, firstImport);
}

/** The module specifiers a file imports, statically or with a literal dynamic import. */
function importsOf(text) {
  const specs = new Set();
  const code = text.replace(/^\s*\/\/.*$/gm, '');
  for (const m of code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) specs.add(m[1]);
  for (const m of code.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) specs.add(m[1]);
  for (const m of code.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.add(m[1]);
  return [...specs];
}

/** A local import's file: the path as written, else the `.ts` file a `.js` specifier names under tsx. */
function localFile(fromFile, spec) {
  const target = path.resolve(path.dirname(fromFile), spec);
  if (existsSync(target) && statSync(target).isFile()) return target;
  const ts = target.replace(/\.js$/, '.ts');
  if (ts !== target && existsSync(ts)) return ts;
  return undefined;
}

/**
 * Each import of the package's build in `file` and in the files under examples/ it imports:
 * `{ from, spec, resolved }`, where `resolved` is the built file it resolves to, or an error.
 */
function buildImports(file) {
  const seen = new Set();
  const found = [];
  const visit = (abs) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    const text = readFileSync(abs, 'utf8');
    for (const spec of importsOf(text)) {
      const from = path.relative(root, abs);
      if (spec === PACKAGE_NAME || spec.startsWith(`${PACKAGE_NAME}/`)) {
        let resolved;
        try {
          resolved = fileURLToPath(import.meta.resolve(spec));
        } catch (err) {
          found.push({ from, spec, error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        found.push({ from, spec, resolved });
      } else if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(abs), spec);
        if (target === distDir || target.startsWith(distDir + path.sep)) {
          found.push({ from, spec, resolved: target });
        } else if (target.startsWith(examplesDir + path.sep)) {
          const local = localFile(abs, spec);
          assert.ok(local, `${from} imports ${spec}, which does not exist`);
          visit(local);
        }
      }
    }
  };
  visit(path.join(root, file));
  return found;
}

/** The environment of a clone with no provider configured: every `*_API_KEY` and provider override removed. */
function envWithoutProviderKeys() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/_API_KEY(S)?$/.test(key) || /^AGENTOS_(PROVIDER|MODEL)$/.test(key) || /_BASE_URL$/.test(key)) continue;
    env[key] = value;
  }
  return env;
}

function runExample(name, env, args = []) {
  return spawnSync(process.execPath, [runner, name, ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });
}

const links = readmeExampleLinks();
const linkedFiles = [...new Set(links.flatMap(filesOf))];

test('README.md links examples', () => {
  assert.ok(links.length > 0, 'README.md links no file under examples/');
});

test('the package is built (dist/index.js), as `pnpm install` leaves a clone', () => {
  assert.ok(existsSync(path.join(distDir, 'index.js')), 'dist/index.js is missing: run `pnpm run build` before this test');
});

test('every linked example is a script `pnpm example` runs, or an integration sample the examples guide lists', () => {
  const listing = spawnSync(process.execPath, [runner, '--list'], { cwd: root, encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.stderr);
  const [scriptsPart, samplesPart = ''] = listing.stdout.split(/\n\s*\nIntegration samples/);
  const scripts = new Set(scriptsPart.split('\n').slice(1).map((line) => line.trim()).filter(Boolean));
  const guide = readFileSync(path.join(root, 'docs', 'getting-started', 'EXAMPLES.md'), 'utf8');
  const samplesSection = guide.slice(guide.indexOf('### Integration samples'));
  assert.ok(guide.includes('### Integration samples'), 'the examples guide has no "Integration samples" heading');
  for (const file of linkedFiles) {
    if (isSample(file)) {
      assert.ok(samplesPart.includes(`${file}`), `pnpm example does not list ${file} as an integration sample`);
      assert.ok(samplesSection.includes(path.basename(file)), `the examples guide does not list ${file} under "Integration samples"`);
    } else {
      assert.ok(scripts.has(exampleName(file)), `pnpm example does not run ${file} (its listing: ${[...scripts].join(', ')})`);
    }
  }
});

test("every linked script's header names its one command and what it needs", () => {
  for (const file of linkedFiles.filter((f) => !isSample(f))) {
    const header = headerOf(readFileSync(path.join(root, file), 'utf8'));
    assert.ok(header.includes(`pnpm example ${exampleName(file)}`), `${file}'s header does not name \`pnpm example ${exampleName(file)}\``);
    assert.match(header, /Needs:/, `${file}'s header has no "Needs:" line`);
  }
});

test('every linked file that imports the package says it imports the build, and each import resolves to a built file', () => {
  for (const file of linkedFiles) {
    const imports = buildImports(file);
    if (imports.length === 0) continue;
    const header = headerOf(readFileSync(path.join(root, file), 'utf8'));
    assert.match(header, /\bdist\b/, `${file} imports the package's build but its header does not say so`);
    assert.match(header, /pnpm (install|run build)/, `${file}'s header does not say how the build is made`);
    for (const entry of imports) {
      assert.ok(!entry.error, `${entry.from} imports ${entry.spec}, which does not resolve: ${entry.error}`);
      assert.ok(
        entry.resolved === distDir || entry.resolved.startsWith(distDir + path.sep),
        `${entry.from} imports ${entry.spec}, which resolves outside dist/: ${entry.resolved}`,
      );
      const file = existsSync(entry.resolved) && statSync(entry.resolved).isDirectory()
        ? path.join(entry.resolved, 'index.js')
        : entry.resolved;
      assert.ok(existsSync(file), `${entry.from} imports ${entry.spec}, which resolves to ${path.relative(root, file)}, not a built file`);
    }
  }
});

/** The first API-key variable a script's `Needs:` line names, or undefined when it needs none. */
function neededKey(file) {
  const header = headerOf(readFileSync(path.join(root, file), 'utf8'));
  const needs = header.slice(header.indexOf('Needs:'));
  if (/Needs:\s*no API key/.test(needs)) return undefined;
  return needs.match(/\b[A-Z][A-Z0-9_]*_API_KEY\b/)?.[0];
}

const keyedScripts = linkedFiles.filter((f) => !isSample(f) && neededKey(f) !== undefined);
const offlineScripts = linkedFiles.filter((f) => {
  if (isSample(f) || neededKey(f) !== undefined) return false;
  const header = headerOf(readFileSync(path.join(root, f), 'utf8'));
  return /Needs:\s*no API key and no network/.test(header);
});

for (const file of keyedScripts) {
  test(`pnpm example ${exampleName(file)} with no provider key stops with exit code 2 and names ${neededKey(file)}`, () => {
    const result = runExample(exampleName(file), envWithoutProviderKeys());
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, 2, `exit code ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.ok(result.stderr.includes(neededKey(file)), `stderr does not name ${neededKey(file)}:\n${result.stderr}`);
  });
}

for (const file of offlineScripts) {
  test(`pnpm example ${exampleName(file)} runs with no key and exits 0`, () => {
    const result = runExample(exampleName(file), envWithoutProviderKeys());
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, 0, `exit code ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  });
}

test('pnpm example names an integration sample as one and exits 2 without running it', () => {
  const sample = linkedFiles.find(isSample);
  assert.ok(sample, 'README.md links no integration sample');
  const result = runExample(exampleName(sample), envWithoutProviderKeys());
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /integration sample/);
});

test('pnpm example high-level-api with only the key of the provider AGENTOS_PROVIDER names stops with exit code 2 and names OPENAI_API_KEY', () => {
  const env = { ...envWithoutProviderKeys(), AGENTOS_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-not-used' };
  const result = runExample('high-level-api', env);
  assert.equal(result.status, 2, `exit code ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.ok(result.stderr.includes('OPENAI_API_KEY'), `stderr does not name OPENAI_API_KEY:\n${result.stderr}`);
});

for (const commander of ['mars-genesis-engineer', 'mars-genesis-visionary']) {
  test(`pnpm example mars-genesis/${commander} 1 --live without SERPER_API_KEY stops with exit code 2 and names it`, () => {
    const env = { ...envWithoutProviderKeys(), OPENAI_API_KEY: 'sk-not-used' };
    const result = runExample(`mars-genesis/${commander}`, env, ['1', '--live']);
    assert.equal(result.status, 2, `exit code ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.ok(result.stderr.includes('SERPER_API_KEY'), `stderr does not name SERPER_API_KEY:\n${result.stderr}`);
  });
}
