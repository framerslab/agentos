/**
 * The README's code, run as the README says to run it, against the built package.
 *
 * Every fenced (```` ``` ```` or `~~~`) `js`, `mjs`, `javascript`, `ts` or `typescript`
 * block in README.md that imports `@framers/agentos` or one of its subpaths (an `import` or
 * `export ... from` declaration, or `import('...')`) runs as its own program (`node`, with tsx for TypeScript), from a
 * folder inside this repository, so the package name resolves to `dist/` through the
 * package's `exports` map as it does for an installed package. Before it runs:
 *
 * - the environment holds no provider key, base URL or AgentOS override, then gets the
 *   API key of each provider the block names (`provider: '<id>'`); a block that names
 *   none gets the first API-key variable the README's text before it names;
 * - `HOME` is an empty folder, and a soul path the block names (`soul: '~/...'`) is a
 *   workspace holding a `SOUL.md`;
 * - scripts/fixtures/readme-claims-provider.mjs answers the OpenAI, Anthropic and Gemini
 *   APIs at their own origins with a fixed reply, answers a loopback request as nothing
 *   listening (a local Ollama the block does not ask for), and refuses every other request,
 *   so nothing reaches the network and no real key is used.
 *
 * Each block must exit 0 and send no refused request. Each call that prints a model result
 * (`console.log(...)` or `process.stdout.write(...)` with an argument reading `.text` or
 * `textDelta`) adds one copy of the reply the output must hold, and each module-scope
 * `const x = await <receiver>.send(...)` or `.generate(...)` result must carry the reply in its
 * `text`. When the block calls a model, it must call the providers it names. A README line
 * whose code stops working fails the build.
 *
 * The test reads each block through the TypeScript parser, so text in a comment, a string, a
 * regular expression or a template's literal part never counts as an import, a provider, a
 * print or a model call.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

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

/**
 * README.md's fenced code blocks, each with its language (the info string's first word),
 * its text and the README text before it. A fence opens with three or more backticks or
 * tildes, indented up to three spaces, and closes on a line of the same character, at least
 * as long, with nothing after it but spaces (CommonMark's fenced code blocks).
 */
function fencedBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const blocks = [];
  let proseStart = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const open = lines[i].match(/^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)?.*$/);
    if (!open || (open[1][0] === '`' && lines[i].slice(lines[i].indexOf(open[1]) + open[1].length).includes('`'))) continue;
    const fence = open[1];
    const closing = new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`);
    const start = i;
    const body = [];
    for (i += 1; i < lines.length && !closing.test(lines[i]); i += 1) body.push(lines[i]);
    blocks.push({ line: start + 1, lang: (open[2] ?? '').toLowerCase(), code: body.join('\n'), before: lines.slice(proseStart, start).join('\n') });
    proseStart = i + 1;
  }
  return blocks;
}

const readmeBlocks = () => fencedBlocks(readFileSync(path.join(root, 'README.md'), 'utf8'));

const parsed = new Map();

/**
 * The block's syntax tree, read as an ES module (each block runs as one), so a top-level
 * `await` is an await expression and comments, strings, regular expressions and template text
 * are tokens of their own.
 */
function syntaxOf(code) {
  let file = parsed.get(code);
  if (!file) {
    file = ts.createSourceFile(
      'block.mts',
      code,
      { languageVersion: ts.ScriptTarget.Latest, setExternalModuleIndicator: (sourceFile) => { sourceFile.externalModuleIndicator = true; } },
      true,
      ts.ScriptKind.TS,
    );
    parsed.set(code, file);
  }
  return file;
}

/** Every node of the block's syntax tree, in source order. */
function* nodesOf(code) {
  const stack = [syntaxOf(code)];
  while (stack.length > 0) {
    const node = stack.pop();
    yield node;
    const children = [];
    ts.forEachChild(node, (child) => {
      children.push(child);
    });
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
}

/** A property's name when it is written as a name or a string (`provider:` or `'provider':`). */
const propertyName = (node) => (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : undefined);

/** The string values of every `<name>: '<value>'` property in the block. */
function stringProperties(code, name) {
  const values = [];
  for (const node of nodesOf(code)) {
    if (ts.isPropertyAssignment(node) && propertyName(node) === name && ts.isStringLiteralLike(node.initializer)) values.push(node.initializer.text);
  }
  return values;
}

const isPackageSpecifier = (node) =>
  node !== undefined && ts.isStringLiteralLike(node) && (node.text === PACKAGE_NAME || node.text.startsWith(`${PACKAGE_NAME}/`));

/** Whether code imports the package or a subpath: an `import` or `export ... from` declaration, or `import('...')`. */
function importsPackage(code) {
  for (const node of nodesOf(code)) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && isPackageSpecifier(node.moduleSpecifier)) return true;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && isPackageSpecifier(node.arguments[0])) return true;
  }
  return false;
}

const programs = readmeBlocks().filter((b) => ['js', 'mjs', 'javascript', 'ts', 'typescript'].includes(b.lang) && importsPackage(b.code));

/** The providers a block names with a `provider: '<id>'` property. */
function providersOf(code) {
  return [...new Set(stringProperties(code, 'provider').filter((id) => /^[a-z0-9-]+$/.test(id)))];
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

/** Makes each soul workspace a block names with a `soul: '~/<path>'` property: the folder under `home`, with a SOUL.md. */
function makeSouls(code, home) {
  for (const soul of stringProperties(code, 'soul')) {
    if (!soul.startsWith('~/')) continue;
    const dir = path.join(home, soul.slice(2));
    mkdirSync(dir, { recursive: true });
    const id = path.basename(dir);
    const name = id.charAt(0).toUpperCase() + id.slice(1);
    writeFileSync(path.join(dir, 'SOUL.md'), `---\nname: ${name}\nagentId: ${id}\n---\n\n## Who You Are\n\n${name}, an assistant.\n`);
  }
}

/** The name of the member a call invokes (`tutor.send(...)` gives `send`), or undefined for a call on a bare name. */
const calledMember = (node) =>
  ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined;

/** Whether the block calls a model: a `.send(`, `.generate(`, `.stream(` or `.processRequest(` member call. */
function callsModel(code) {
  for (const node of nodesOf(code)) {
    if (['send', 'generate', 'stream', 'processRequest'].includes(calledMember(node))) return true;
  }
  return false;
}

/** Whether a callee is `console.log` or `process.stdout.write`. */
const isPrint = (callee) =>
  ts.isPropertyAccessExpression(callee) &&
  ((callee.name.text === 'log' && ts.isIdentifier(callee.expression) && callee.expression.text === 'console') ||
    (callee.name.text === 'write' &&
      ts.isPropertyAccessExpression(callee.expression) &&
      callee.expression.name.text === 'stdout' &&
      ts.isIdentifier(callee.expression.expression) &&
      callee.expression.expression.text === 'process'));

/** Whether an expression reads a model result's text: a `.text` or `.textDelta` property, or a `textDelta` name. */
function readsModelText(node) {
  if (ts.isPropertyAccessExpression(node) && ['text', 'textDelta'].includes(node.name.text)) return true;
  if (ts.isIdentifier(node) && node.text === 'textDelta') return true;
  return ts.forEachChild(node, readsModelText) === true;
}

/** How many calls print a model result: `console.log(...)` or `process.stdout.write(...)` with an argument that reads its text. */
function modelPrints(code) {
  let count = 0;
  for (const node of nodesOf(code)) {
    if (ts.isCallExpression(node) && isPrint(node.expression) && node.arguments.some(readsModelText)) count += 1;
  }
  return count;
}

/**
 * The module-scope results a block assigns straight from a model call: `const <name> = await
 * <receiver>.send(...)` or `.generate(...)`, with any receiver (`tutor.session(String('student-1'))`).
 * An initializer that does anything more with the call (`.then(...)`, `.text`, `+ '!'`,
 * `instanceof Object`), awaits another call (`Promise.all([...])`, a bare `send()`), or a
 * declaration inside a function or a block, is not one.
 */
function modelResults(code) {
  const names = [];
  for (const statement of syntaxOf(code).statements) {
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      const init = declaration.initializer;
      if (
        ts.isIdentifier(declaration.name) &&
        init !== undefined &&
        ts.isAwaitExpression(init) &&
        ['send', 'generate'].includes(calledMember(init.expression))
      ) {
        names.push(declaration.name.text);
      }
    }
  }
  return names;
}

/** Code appended to a block: writes each assigned result's text to stderr on one marked line. */
function resultProbe(names) {
  return names
    .map((name) => `process.stderr.write('\\n[readme-claims] ${name}=' + JSON.stringify(${name}?.text ?? null) + '\\n');`)
    .join('\n');
}

test('a block is selected by an import of the package, never by text in a comment, a string or a regular expression', () => {
  for (const code of [
    "import { agent } from '@framers/agentos';",
    "import { x } from '@framers/agentos/orchestration';",
    "import '@framers/agentos';",
    "const { agent } = await import('@framers/agentos');",
    "export { agent } from \"@framers/agentos\";",
    "const loaded = `${typeof (await import('@framers/agentos')).agent}`;",
    "import 'node:fs'; import '@framers/agentos';",
    "function setup() {} import '@framers/agentos/orchestration';",
    "let n = 4; n++ / 2; const { agent } = await import('@framers/agentos');",
  ]) assert.equal(importsPackage(code), true, code);
  for (const code of [
    "// await import('@framers/agentos');",
    "/* import { agent } from '@framers/agentos'; */\nconst a = 1;",
    "const s = \"import { agent } from '@framers/agentos'\";",
    "const t = `await import('@framers/agentos')`;",
    "const u = 'x'; const v = \"; import '@framers/agentos'\";",
    "const r = /import '@framers\\/agentos'/;",
    "import { agent } from '@framers/agentos-extensions';",
    "import { z } from 'zod';",
  ]) assert.equal(importsPackage(code), false, code);
});

test('only a module-scope declaration assigned straight from send() or generate() is probed as a model result', () => {
  assert.deepEqual(modelResults([
    "import { agent } from '@framers/agentos';",
    "const first = await tutor.session('student-1').send('Explain recursion.');",
    "const second = await session.send('More?'); // remembers context",
    "const result = await team.generate('Compare TCP and UDP.');",
    "const reply = await tutor.session(String('student-1')).send('Explain recursion.');",
    "const quoted = await tutor.send('A bracket ( in a prompt');",
    "const cleaned = await session.send(prompt.replace(/\\(/g, ''));",
    "const split = await session.send(text.split(/[/(]/).join(' '));",
    "const ratio = await session.send(String(total / 2));",
    "const chained = await tutor",
    "  .session({ id: 'student-2' })",
    "  .generate(`Explain ${topic}.`);",
    "  const indented = await session.send('still module scope');",
    "async function send() { return 'sent'; }",
    "const status = await send();",
    "const exclaimed = await tutor.session(String('student-1')).send('one') + '!';",
    "const continued = await session.send('one')",
    "  + '!';",
    "const isObject = await tutor.send('one')",
    "  instanceof Object;",
    "const replies = await Promise.all([tutor.generate('one'), tutor.generate('two')]);",
    "const text = await tutor.send('one').then((r) => r.text);",
    "const field = await tutor.send('one').text;",
    "async function run() {",
    "const inner = await tutor.generate('Hi');",
    "}",
    "if (ready) {",
    "const scoped = await tutor.send('Hi');",
    "}",
    "let reassigned = await tutor.send('Hi');",
  ].join('\n')), ['first', 'second', 'result', 'reply', 'quoted', 'cleaned', 'split', 'ratio', 'chained', 'indented']);
});

test('providers, souls, prints and model calls are read from code, never from comments or strings', () => {
  assert.deepEqual(providersOf([
    "/* Alternative: provider: 'ollama' */",
    "// provider: 'gemini'",
    "const a = agent({ baseUrl: 'http://localhost:1/v1', provider: 'anthropic' });",
    "const b = agent({ 'provider': 'openai', note: \"provider: 'mistral'\" });",
  ].join('\n')), ['anthropic', 'openai']);

  assert.deepEqual(stringProperties([
    "// const old = souledAgent({ soul: '~/old' });",
    "const aria = await souledAgent({ provider: 'anthropic', soul: '~/.agentos/agents/aria' });",
  ].join('\n'), 'soul'), ['~/.agentos/agents/aria']);

  assert.equal(modelPrints([
    'console.log(reply.text);',
    '// console.log(reply.text);',
    "console.log('read .text later');",
    'console.log(`Answer: ${second.text}`);',
    'for (const chunk of chunks) process.stdout.write(chunk.textDelta);',
    'console.log(reply);',
  ].join('\n')), 3);

  assert.equal(callsModel("// await tutor.send('Hi');\nconst note = 'agent.generate(x)';"), false);
  assert.equal(callsModel("const parts = agent.stream('Hi');"), true);
});

test('fenced blocks open and close as CommonMark fences do', () => {
  const blocks = fencedBlocks([
    '~~~js title=example',
    'const a = `x`;',
    '```',
    '~~~',
    '````ts',
    '```',
    'still inside',
    '````  ',
    '``` js',
    'spaced',
    '```',
  ].join('\n'));
  assert.deepEqual(blocks.map((b) => [b.lang, b.code]), [
    ['js', 'const a = `x`;\n```'],
    ['ts', '```\nstill inside'],
    ['js', 'spaced'],
  ]);
});

test('LF and CRLF line endings give the same fenced blocks', () => {
  const lines = [
    'Intro text.',
    '~~~js title=example',
    'const a = `x`;',
    '```',
    '~~~',
    '````ts',
    'const b = `y`;',
    '````  ',
    '``` js',
    'spaced',
    '```',
    'Outro.',
  ];
  const lf = fencedBlocks(lines.join('\n'));
  const crlf = fencedBlocks(lines.join('\r\n'));
  assert.equal(lf.length, 3);
  assert.deepEqual(crlf, lf);
  assert.deepEqual(crlf.map((b) => b.code), ['const a = `x`;\n```', 'const b = `y`;', 'spaced']);
  assert.deepEqual(crlf.map((b) => b.line), [2, 6, 9]);
});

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
      const results = modelResults(block.code);
      writeFileSync(file, `${block.code}\n${resultProbe(results)}\n`);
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
      const printed = result.stdout.split(REPLY).length - 1;
      assert.ok(printed >= modelPrints(block.code), `the block has ${modelPrints(block.code)} statements that print a model result, and its output holds the reply ${printed} times:\n${report}`);
      for (const name of results) {
        const line = result.stderr.split('\n').find((l) => l.startsWith(`[readme-claims] ${name}=`));
        assert.ok(line, `the block's result \`${name}\` was not reached:\n${report}`);
        const text = JSON.parse(line.slice(`[readme-claims] ${name}=`.length));
        assert.ok(typeof text === 'string' && text.includes(REPLY), `the block's result \`${name}\` has the text ${JSON.stringify(text)}, not the model's reply:\n${report}`);
      }
      if (callsModel(block.code)) {
        for (const id of providers) {
          assert.ok(requests.some((r) => PROVIDERS[id].kinds.test(r.kind)), `the block named ${id} and called no ${id} model:\n${report}`);
        }
        assert.ok(requests.some((r) => !['refused', 'unreachable', 'models'].includes(r.kind)), `the block called no model:\n${report}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
