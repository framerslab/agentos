/**
 * The README's code, run as the README says to run it, against the built package.
 *
 * Every fenced (```` ``` ```` or `~~~`) `js`, `mjs`, `javascript`, `ts` or `typescript`
 * block in README.md that imports `@framers/agentos` or one of its subpaths (`import ... from`,
 * a side-effect `import '...'`, or `await import('...')`) runs as its own program (`node`, with tsx for TypeScript), from a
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
 * Each block must exit 0 and send no refused request. Each statement that prints a model
 * result (an argument naming `.text` or `textDelta`) adds one copy of the reply the output
 * must hold, and each top-level `const x = await ....send(...)` or `.generate(...)` result
 * must carry the reply in its `text`. When the block calls a model, it must call the
 * providers it names. A README line whose code stops working fails the build.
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

/**
 * README.md's fenced code blocks, each with its language (the info string's first word),
 * its text and the README text before it. A fence opens with three or more backticks or
 * tildes, indented up to three spaces, and closes on a line of the same character, at least
 * as long, with nothing after it but spaces (CommonMark's fenced code blocks).
 */
function fencedBlocks(markdown) {
  const lines = markdown.split('\n');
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

/**
 * `code` as the import check and the result probes read it: comments removed, the text of every
 * string blanked except a quoted specifier right after `from`, `import` or `import(`, every
 * regular expression literal replaced by `/_/` and its flags, and the literal text of every
 * template blanked while its `${...}` substitutions are read as code. An import in a comment, a
 * string, a regular expression or a template's text selects nothing; one in a substitution counts.
 */
const importSyntax = (code) => scanCode(code, 0, false).out;

/** Reads code from `start`; inside a template substitution it stops after the `}` that closes it. */
function scanCode(code, start, inSubstitution) {
  let out = '';
  let depth = 0;
  let i = start;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (inSubstitution && ch === '}' && depth === 0) return { out, end: i + 1 };
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end < 0 ? code.length : end + 2;
      out += ' ';
      continue;
    }
    if (ch === '/' && startsRegex(out)) {
      const end = regexEnd(code, i);
      if (end > 0) {
        out += `/_/${code.slice(regexBodyEnd(code, i) + 1, end)}`;
        i = end;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < code.length && code[j] !== ch && code[j] !== '\n') j += code[j] === '\\' ? 2 : 1;
      out += /(?:\bfrom|\bimport)\s*\(?\s*$/.test(out) ? code.slice(i, j + 1) : `${ch}${ch}`;
      i = j + 1;
      continue;
    }
    if (ch === '`') {
      out += '`';
      let j = i + 1;
      while (j < code.length && code[j] !== '`') {
        if (code[j] === '\\') {
          j += 2;
        } else if (code[j] === '$' && code[j + 1] === '{') {
          const substitution = scanCode(code, j + 2, true);
          out += `\${${substitution.out}}`;
          j = substitution.end;
        } else {
          j += 1;
        }
      }
      out += '`';
      i = j + 1;
      continue;
    }
    if (inSubstitution && ch === '{') depth += 1;
    if (inSubstitution && ch === '}') depth -= 1;
    out += ch;
    i += 1;
  }
  return { out, end: i };
}

/**
 * Whether a `/` after the code read so far starts a regular expression literal and not a
 * division: it does after an operator, an opening bracket, a separator or a keyword such as
 * `return`, and not after a name, a number or a closing `)` or `]`.
 */
function startsRegex(before) {
  const text = before.trimEnd();
  return (
    text === '' ||
    /[(,=:[!&|?{};+\-*%<>~^]$/.test(text) ||
    /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|instanceof|yield|await)$/.test(text)
  );
}

/** The index of the `/` that closes the regular expression literal opening at `start`, or -1 when none closes on its line. */
function regexBodyEnd(code, start) {
  let inClass = false;
  for (let i = start + 1; i < code.length && code[i] !== '\n'; i += 1) {
    const ch = code[i];
    if (ch === '\\') i += 1;
    else if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return i;
  }
  return -1;
}

/** The index right after the regular expression literal opening at `start`, its flags included, or -1 when none closes on its line. */
function regexEnd(code, start) {
  const close = regexBodyEnd(code, start);
  if (close < 0) return -1;
  let j = close + 1;
  while (j < code.length && /[a-z]/i.test(code[j])) j += 1;
  return j;
}

const PACKAGE_SPECIFIER = `['"]${PACKAGE_NAME.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?:/[^'"]*)?['"]`;
/**
 * Whether code imports the package or a subpath: `import ... from`, `import()`, or a side-effect
 * import at the start of a statement (a line's start, or after `;` or `}` on the same line).
 */
const importsPackage = (code) =>
  new RegExp(`\\bfrom\\s+${PACKAGE_SPECIFIER}|(?:^|[;}])\\s*import\\s+${PACKAGE_SPECIFIER}|\\bimport\\s*\\(\\s*${PACKAGE_SPECIFIER}\\s*\\)`, 'm').test(importSyntax(code));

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

/** How many statements print a model result: `console.log(...)` or `process.stdout.write(...)` whose argument names `.text` or `textDelta`. */
function modelPrints(code) {
  let count = 0;
  for (const m of code.matchAll(/(?:console\.log|process\.stdout\.write)\(([^;\n]*)\)/g)) {
    if (/\.text\b|textDelta/.test(m[1])) count += 1;
  }
  return count;
}

/**
 * The top-level results a block assigns straight from a model call: `const <name> = await
 * <chain>` that ends the declaration, where the chain is a name followed by member accesses and
 * calls with any arguments (`tutor.session(String('student-1'))`) and its last segment is a
 * `.send(...)` or `.generate(...)` member call. `await Promise.all([tutor.generate('one')])` ends
 * in `.all(...)`, a bare `await send()` calls no member, and `await tutor.send('one') + '!'`
 * transforms the result, so none of them is one. The code is read as `importSyntax()` gives it,
 * so brackets inside comments, strings and regular expressions do not count.
 */
function modelResults(code) {
  const masked = importSyntax(code);
  const names = [];
  for (const m of masked.matchAll(/^const\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+/gm)) {
    const call = finalCall(masked, m.index + m[0].length);
    if (call && ['send', 'generate'].includes(call.member) && endsStatement(masked, call.end)) names.push(m[1]);
  }
  return names;
}

/**
 * The chain starting at `start`: the member name of the call that ends it (`a.b(x).send(y)` gives
 * `send`; null when it ends in a member access, in a call on a bare name or in a call whose callee
 * is itself a call) and the index right after it. Null when the text there does not start with a name.
 */
function finalCall(code, start) {
  const NAME = /^[A-Za-z_$][\w$]*/;
  const skipSpace = (i) => {
    while (i < code.length && /\s/.test(code[i])) i += 1;
    return i;
  };
  let match = NAME.exec(code.slice(start));
  if (!match) return null;
  // Only a name reached through `.` is a member; the chain's first name is not.
  let member = null;
  let called = null;
  let i = start + match[0].length;
  for (;;) {
    const at = skipSpace(i);
    if (code[at] === '.') {
      const nameAt = skipSpace(at + 1);
      match = NAME.exec(code.slice(nameAt));
      if (!match) return null;
      member = match[0];
      called = null;
      i = nameAt + match[0].length;
    } else if (code[at] === '(') {
      const close = closingBracket(code, at);
      if (close < 0) return null;
      called = member;
      member = null;
      i = close + 1;
    } else {
      return { member: called, end: i };
    }
  }
}

/**
 * Whether the declaration ends at `i`: a `;`, the end of the code, or a line break after which
 * the next line does not continue the expression with an operator, a comma or a template.
 */
function endsStatement(code, i) {
  let j = i;
  while (j < code.length && (code[j] === ' ' || code[j] === '\t')) j += 1;
  if (j >= code.length || code[j] === ';') return true;
  if (code[j] !== '\n' && code[j] !== '\r') return false;
  while (j < code.length && /\s/.test(code[j])) j += 1;
  return j >= code.length || !/[+\-*/%&|^<>=?:,[(.`]/.test(code[j]);
}

/** The index of the bracket closing the one at `open`, counting `()`, `[]` and `{}`; -1 when unclosed or mismatched. */
function closingBracket(code, open) {
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  for (let i = open; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '(' || ch === '[' || ch === '{') stack.push(ch);
    else if (ch in pairs) {
      if (stack.pop() !== pairs[ch]) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** Code appended to a block: writes each assigned result's text to stderr on one marked line. */
function resultProbe(names) {
  return names
    .map((name) => `process.stderr.write('\\n[readme-claims] ${name}=' + JSON.stringify(${name}?.text ?? null) + '\\n');`)
    .join('\n');
}

test('a block is selected by an import of the package, never by one in a comment or a string', () => {
  for (const code of [
    "import { agent } from '@framers/agentos';",
    "import { x } from '@framers/agentos/orchestration';",
    "import '@framers/agentos';",
    "const { agent } = await import('@framers/agentos');",
    "export { agent } from \"@framers/agentos\";",
    "const loaded = `${typeof (await import('@framers/agentos')).agent}`;",
    "import 'node:fs'; import '@framers/agentos';",
    "function setup() {} import '@framers/agentos/orchestration';",
  ]) assert.equal(importsPackage(code), true, code);
  for (const code of [
    "// await import('@framers/agentos');",
    "/* import { agent } from '@framers/agentos'; */\nconst a = 1;",
    "const s = \"import { agent } from '@framers/agentos'\";",
    "const t = `await import('@framers/agentos')`;",
    "const u = 'x'; const v = \"; import '@framers/agentos'\";",
    "import { agent } from '@framers/agentos-extensions';",
    "import { z } from 'zod';",
  ]) assert.equal(importsPackage(code), false, code);
});

test('only a declaration assigned straight from send() or generate() is probed as a model result', () => {
  assert.deepEqual(modelResults([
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
    "async function send() { return 'sent'; }",
    "const status = await send();",
    "const exclaimed = await tutor.session(String('student-1')).send('one') + '!';",
    "const continued = await session.send('one')",
    "  + '!';",
    "const replies = await Promise.all([tutor.generate('one'), tutor.generate('two')]);",
    "const text = await tutor.send('one').then((r) => r.text);",
    "const field = await tutor.send('one').text;",
    "  const nested = await session.send('indented');",
  ].join('\n')), ['first', 'second', 'result', 'reply', 'quoted', 'cleaned', 'split', 'ratio', 'chained']);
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
