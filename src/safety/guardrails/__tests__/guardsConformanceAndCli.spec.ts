/**
 * @fileoverview Cross-language GUARDS.md 1.0 conformance suite verifying TypeScript
 * policy parsing/merging/streaming, the zero-dependency Node CLI + coding-agent hooks,
 * and the zero-dependency Python 3.9+ reference port against the shared fixtures.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { guardStream } from '../guardStream';
import {
  GuardsPolicyParseError,
  mergeGuardsPolicies,
  parseGuardsPolicy,
  parseGuardsPolicySafe,
} from '../guardsPolicy';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const FIXTURES_PATH = path.join(REPO_ROOT, 'conformance', 'guards-md-v1', 'fixtures.json');
const CLI_PATH = path.join(REPO_ROOT, 'packages', 'guards-cli', 'guards-md.mjs');
const PY_DIR = path.join(REPO_ROOT, 'packages', 'guards-md-py');

interface ConformanceFixtures {
  parseValid: Array<{ id: string; markdown: string; expected: Record<string, unknown> }>;
  parseInvalid: Array<{ id: string; markdown: string; reason: string }>;
  mergeMonotonic: Array<{
    id: string;
    parentMarkdown: string;
    childMarkdown: string;
    expected?: Record<string, unknown>;
    expectedContainsCategories?: string[];
  }>;
  streamingVectors: Array<{ id: string; payloadParts: string[]; expected: string }>;
}

function splitChunks(text: string, mode: '1-byte' | '3-byte' | 'random'): string[] {
  if (mode === '1-byte' || mode === '3-byte') {
    const step = mode === '1-byte' ? 1 : 3;
    const out: string[] = [];
    for (let i = 0; i < text.length; i += step) out.push(text.slice(i, i + step));
    return out;
  }
  let state = 1337;
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const step = 1 + (state % 7);
    out.push(text.slice(i, i + step));
    i += step;
  }
  return out;
}

async function* chunksToAsyncIterable(chunks: readonly string[]): AsyncGenerator<string> {
  for (const ch of chunks) yield ch;
}

function expectSubset(actual: unknown, expected: unknown): void {
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    expect(actual).toBeTruthy();
    expect(typeof actual).toBe('object');
    for (const [key, val] of Object.entries(expected as Record<string, unknown>)) {
      expectSubset((actual as Record<string, unknown>)[key], val);
    }
    return;
  }
  expect(actual).toEqual(expected);
}

describe('GUARDS.md 1.0 cross-language conformance, CLI, hooks, and Python port', () => {
  const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, 'utf8')) as ConformanceFixtures;

  it('passes all shared conformance policy parsing and monotonic merge vectors in TypeScript', () => {
    for (const c of fixtures.parseValid) {
      const parsed = parseGuardsPolicy(c.markdown);
      expectSubset(parsed, c.expected);
    }
    for (const c of fixtures.parseInvalid) {
      expect(() => parseGuardsPolicy(c.markdown), c.id).toThrow(GuardsPolicyParseError);
      const safe = parseGuardsPolicySafe(c.markdown);
      expect(safe.ok).toBe(false);
      expect(safe.policy.mode).toBe('enforce');
    }
    for (const c of fixtures.mergeMonotonic) {
      const merged = mergeGuardsPolicies(
        parseGuardsPolicy(c.parentMarkdown),
        parseGuardsPolicy(c.childMarkdown),
      );
      if (c.expected) expectSubset(merged, c.expected);
      if (c.expectedContainsCategories) {
        for (const cat of c.expectedContainsCategories) {
          expect(merged.piiRedaction.categories).toContain(cat);
        }
      }
    }
  });

  it('passes all shared split-chunk streaming vectors across 1-byte, 3-byte, and random partitions', async () => {
    for (const vec of fixtures.streamingVectors) {
      const payload = vec.payloadParts.join('');
      for (const mode of ['1-byte', '3-byte', 'random'] as const) {
        let out = '';
        for await (const chunk of guardStream(chunksToAsyncIterable(splitChunks(payload, mode)))) {
          out += chunk;
        }
        expect(out, `${vec.id} (${mode})`).toBe(vec.expected);
      }
    }
  });

  it('runs guards-md CLI conformance, init, check, convert-guardrails, and fail-closed PreToolUse hooks', () => {
    const confOut = execFileSync(process.execPath, [CLI_PATH, 'verify-conformance', '--fixtures', FIXTURES_PATH], {
      encoding: 'utf8',
    });
    expect(confOut).toContain('CONFORMANCE PASS');

    // Validate the real repository root GUARDS.md tree via the CLI
    const repoCheckOut = execFileSync(process.execPath, [CLI_PATH, 'check', REPO_ROOT, '--json'], {
      encoding: 'utf8',
    });
    const repoCheckJson = JSON.parse(repoCheckOut) as { ok: boolean; filesChecked: number };
    expect(repoCheckJson.ok).toBe(true);
    expect(repoCheckJson.filesChecked).toBeGreaterThanOrEqual(1);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guards-md-cli-'));
    try {
      // init + --link-agents-md (idempotent)
      execFileSync(process.execPath, [CLI_PATH, 'init', '--dir', tmpDir, '--link-agents-md'], {
        encoding: 'utf8',
      });
      expect(fs.existsSync(path.join(tmpDir, 'GUARDS.md'))).toBe(true);
      const agentsText = fs.readFileSync(path.join(tmpDir, 'AGENTS.md'), 'utf8');
      expect(agentsText).toContain('GUARDS.md');

      // check --json on initialized repo
      const checkOut = execFileSync(process.execPath, [CLI_PATH, 'check', tmpDir, '--json'], {
        encoding: 'utf8',
      });
      const checkJson = JSON.parse(checkOut) as { ok: boolean; filesChecked: number };
      expect(checkJson.ok).toBe(true);
      expect(checkJson.filesChecked).toBe(1);

      // convert-guardrails
      const legacyPath = path.join(tmpDir, 'GUARDRAILS.md');
      const convertedOut = path.join(tmpDir, 'converted-GUARDS.md');
      fs.writeFileSync(legacyPath, '# GUARDRAILS.md\n\n- Never leak customer tokens.\n', 'utf8');
      execFileSync(process.execPath, [CLI_PATH, 'convert-guardrails', legacyPath, '--out', convertedOut], {
        encoding: 'utf8',
      });
      const convertedPolicy = parseGuardsPolicy(fs.readFileSync(convertedOut, 'utf8'));
      expect(convertedPolicy.mode).toBe('enforce');

      // install-hooks --tool all
      execFileSync(process.execPath, [CLI_PATH, 'install-hooks', '--tool', 'all', '--dir', tmpDir], {
        encoding: 'utf8',
      });
      const hookPath = path.join(tmpDir, '.guards', 'deny-paths-hook.mjs');
      expect(fs.existsSync(hookPath)).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, '.claude', 'settings.json'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, '.codex', 'hooks.json'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, '.opencode', 'plugins', 'guards-md-deny-paths.mjs'))).toBe(true);

      // Verify generated fail-closed hook blocks denied paths (exit 2), dangling + resolved symlinks, dot-prefix in-repo paths, OpenCode lowercase read/filePath, and subdir invocation
      const runHook = (toolName: string, toolInput: Record<string, unknown>, cwd = tmpDir) =>
        spawnSync(process.execPath, [hookPath], {
          cwd,
          input: JSON.stringify({ tool_name: toolName, tool_input: toolInput }),
          encoding: 'utf8',
        });

      const envFile = path.join(tmpDir, '.env');
      const symlinkAlias = path.join(tmpDir, 'public.txt');
      // Dangling symlink public.txt -> .env before .env exists on disk
      fs.symlinkSync('.env', symlinkAlias);
      expect(runHook('Write', { file_path: 'public.txt' }).status).toBe(2);

      // Symlink cycle fails closed at max hop depth
      fs.symlinkSync('loop-b.txt', path.join(tmpDir, 'loop-a.txt'));
      fs.symlinkSync('loop-a.txt', path.join(tmpDir, 'loop-b.txt'));
      expect(runHook('Write', { file_path: 'loop-a.txt' }).status).toBe(2);

      // Now create .env so public.txt resolves to an existing denied target
      fs.writeFileSync(envFile, 'SECRET=1\n', 'utf8');
      const subDir = path.join(tmpDir, 'src');
      fs.mkdirSync(subDir, { recursive: true });

      // Configure an in-repository "..private/**" deny pattern and verify it is not misclassified as outside repoRoot
      const rootGuardsPath = path.join(tmpDir, 'GUARDS.md');
      const updatedGuards = fs
        .readFileSync(rootGuardsPath, 'utf8')
        .replace('    - "**/*id_rsa*"', '    - "**/*id_rsa*"\n    - "..private/**"');
      expect(updatedGuards).toContain('    - "..private/**"');
      fs.writeFileSync(rootGuardsPath, updatedGuards, 'utf8');
      expect(runHook('Write', { file_path: '..private/customer.txt' }).status).toBe(2);
      const dotDotPrivateDir = path.join(tmpDir, '..private');
      fs.mkdirSync(dotDotPrivateDir, { recursive: true });
      fs.writeFileSync(path.join(dotDotPrivateDir, 'customer.txt'), 'record\n', 'utf8');
      expect(runHook('Read', { file_path: '..private/customer.txt' }).status).toBe(2);

      expect(runHook('Read', { file_path: '.env' }).status).toBe(2);
      expect(runHook('Read', { file_path: 'public.txt' }).status).toBe(2);
      expect(runHook('read', { filePath: '.env' }).status).toBe(2);
      expect(runHook('Read', { file_path: envFile }, subDir).status).toBe(2);
      expect(runHook('Read', { file_path: 'apps/web/.env.production' }).status).toBe(2);
      expect(runHook('Write', { file_path: 'certs/prod.pem' }).status).toBe(2);
      expect(runHook('Edit', { file_path: 'secrets/signing.key' }).status).toBe(2);
      expect(runHook('Read', { file_path: 'docs/schema.keywords.md' }).status).toBe(0);
      expect(runHook('Read', { file_path: 'src/index.ts' }).status).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes all shared conformance vectors in the zero-dependency Python 3 reference port', () => {
    const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
    if (pyCheck.error || pyCheck.status !== 0) {
      // Only skip if running on a minimal local container without python3; CI Ubuntu always provides python3
      if (process.env.CI) {
        throw new Error('python3 is required in CI to verify packages/guards-md-py conformance');
      }
      return;
    }

    const res = spawnSync(
      'python3',
      ['-m', 'unittest', 'discover', '-s', PY_DIR, '-p', 'test_*.py', '-v'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
  });
});
