/**
 * The README's code, run as the README says to run it, against the built package.
 *
 * Every fenced `js`, `mjs`, `ts` or `typescript` block in README.md that imports
 * `@framers/agentos` runs as its own program (`node`, with tsx for TypeScript), from a
 * folder inside this repository, so the package name resolves to `dist/` through the
 * package's `exports` map as it does for an installed package. Before it runs:
 *
 * - the environment holds no provider key, base URL or AgentOS override, then gets the
 *   API key of each provider the block names (`provider: '<id>'`); a block that names
 *   none gets the first API-key variable the README's text before it names;
 * - `HOME` is an empty folder, and a soul path the block names (`soul: '~/...'`) is a
 *   workspace holding a `SOUL.md`;
 * - scripts/fixtures/readme-claims-provider.mjs answers the OpenAI, Anthropic and Gemini
 *   APIs with a fixed reply and refuses every other request, so nothing reaches the
 *   network and no real key is used.
 *
 * Each block must exit 0, send no refused request, print the reply when it prints, and,
 * when it calls a model, call the providers it names. A README line whose code stops
 * working fails the build.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_NAME = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).name;
const fixture = pathToFileURL(path.join(root, 'scripts', 'fixtures', 'readme-claims-provider.mjs')).href;
const REPLY = 'Scripted reply from the README claims test.';

/** The variable each provider reads its API key from, and the request kinds the scripted provider answers for it. */
const PROVIDERS = {
  openai: { key: 'OPENAI_API_KEY', value: 'sk-readme-claims-openai', kinds: /^openai\./ },
  anthropic: { key: 'ANTHROPIC_API_KEY', value: 'sk-ant-readme-claims', kinds: /^anthropic\./ },
  gemini: { key: 'GEMINI_API_KEY', value: 'readme-claims-gemini', kinds: /^gemini\./ },
};
const KEY_VALUES = Object.fromEntries(Object.values(PROVIDERS).map((p) => [p.key, p.value]));

/** README.md's fenced code blocks, each with its language, its text and the README text before it. */
function readmeBlocks() {
  const lines = readFileSync(path.join(root, 'README.md'), 'utf8').split('\n');
  const blocks = [];
  let proseStart = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const open = lines[i].match(/^```(\w*)\s*$/);
    if (!open) continue;
    const start = i;
    const body = [];
    for (i += 1; i < lines.length && !lines[i].startsWith('```'); i += 1) body.push(lines[i]);
    blocks.push({ line: start + 1, lang: open[1], code: body.join('\n'), before: lines.slice(proseStart, start).join('\n') });
    proseStart = i + 1;
  }
  return blocks;
}

const importsPackage = (code) =>
  new RegExp(`from\\s+['"]${PACKAGE_NAME.replace('/', '\\/')}['"]`).test(code);

const programs = readmeBlocks().filter((b) => ['js', 'mjs', 'javascript', 'ts', 'typescript'].includes(b.lang) && importsPackage(b.code));

/** The providers a block names with `provider: '<id>'`, outside comments. */
function providersOf(code) {
  const found = new Set();
  for (const line of code.split('\n')) {
    const text = line.replace(/\/\/.*$/, '');
    for (const m of text.matchAll(/\bprovider\s*:\s*['"]([a-z0-9-]+)['"]/g)) found.add(m[1]);
  }
  return [...found];
}

/** The environment a block runs in, and the providers whose calls it should make. */
function environmentFor(block, home) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/_API_KEYS?$/.test(name) || /_BASE_URL$/.test(name) || /^AGENTOS_/.test(name)) continue;
    env[name] = value;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  const providers = providersOf(block.code);
  for (const id of providers) {
    assert.ok(PROVIDERS[id], `README.md line ${block.line} names provider '${id}', which this test does not script yet: add its key variable and request kinds to PROVIDERS`);
    env[PROVIDERS[id].key] = PROVIDERS[id].value;
  }
  if (providers.length === 0) {
    const named = block.before.match(/\b([A-Z][A-Z0-9]*_API_KEY)\b/)?.[1];
    if (named) {
      assert.ok(KEY_VALUES[named], `README.md line ${block.line} is preceded by ${named}, which this test does not script yet`);
      env[named] = KEY_VALUES[named];
      const id = Object.keys(PROVIDERS).find((p) => PROVIDERS[p].key === named);
      if (id) providers.push(id);
    }
  }
  return { env, providers };
}

/** Makes each soul workspace a block names with `soul: '~/<path>'`: the folder under `home`, with a SOUL.md. */
function makeSouls(code, home) {
  for (const m of code.matchAll(/\bsoul\s*:\s*['"]~\/([^'"]+)['"]/g)) {
    const dir = path.join(home, m[1]);
    mkdirSync(dir, { recursive: true });
    const id = path.basename(dir);
    const name = id.charAt(0).toUpperCase() + id.slice(1);
    writeFileSync(path.join(dir, 'SOUL.md'), `---\nname: ${name}\nagentId: ${id}\n---\n\n## Who You Are\n\n${name}, an assistant.\n`);
  }
}

const callsModel = (code) => /\.(send|generate|stream|processRequest)\(/.test(code);
const prints = (code) => /console\.log\(|process\.stdout\.write\(/.test(code);

test('README.md has code that imports the package', () => {
  assert.ok(programs.length > 0, `README.md has no js or ts block that imports ${PACKAGE_NAME}`);
});

test('the package is built (dist/index.js)', () => {
  assert.ok(existsSync(path.join(root, 'dist', 'index.js')), 'dist/index.js is missing: run `pnpm run build` before this test');
});

for (const block of programs) {
  const typescript = block.lang === 'ts' || block.lang === 'typescript';
  test(`README.md line ${block.line} (${block.lang}) runs as written`, () => {
    const dir = mkdtempSync(path.join(root, '.readme-claims-'));
    try {
      const home = path.join(dir, 'home');
      mkdirSync(home);
      makeSouls(block.code, home);
      const file = path.join(dir, typescript ? 'snippet.mts' : 'snippet.mjs');
      writeFileSync(file, `${block.code}\n`);
      const log = path.join(dir, 'requests.jsonl');
      const { env, providers } = environmentFor(block, home);
      env.READMECLAIMS_LOG = log;
      env.READMECLAIMS_REPLY = REPLY;
      const args = ['--import', fixture, ...(typescript ? ['--import', 'tsx'] : []), file];
      const result = spawnSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8', timeout: 180_000 });
      const requests = existsSync(log)
        ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
        : [];
      const report = `exit ${result.status}${result.signal ? ` (${result.signal})` : ''}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}\nrequests:\n${requests.map((r) => `${r.method} ${r.host}${r.path} ${r.kind}`).join('\n')}`;

      assert.equal(result.error, undefined, `${String(result.error)}\n${report}`);
      assert.equal(result.status, 0, report);
      const refused = requests.filter((r) => r.kind === 'refused');
      assert.deepEqual(refused, [], `the block sent requests the scripted providers do not answer:\n${report}`);
      if (prints(block.code)) assert.ok(result.stdout.includes(REPLY), `the block printed no model reply:\n${report}`);
      if (callsModel(block.code)) {
        for (const id of providers) {
          assert.ok(requests.some((r) => PROVIDERS[id].kinds.test(r.kind)), `the block named ${id} and called no ${id} model:\n${report}`);
        }
        assert.ok(requests.some((r) => r.kind !== 'refused' && r.kind !== 'models'), `the block called no model:\n${report}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
