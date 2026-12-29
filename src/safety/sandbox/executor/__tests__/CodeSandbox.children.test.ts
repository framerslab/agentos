/**
 * What a Python or shell child started by CodeSandbox really sees, with nothing mocked: the variables it is given and
 * the host's PATH, and none of the host's others.
 */
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeSandbox } from '../CodeSandbox';

const has = (program: string): boolean => spawnSync(program, ['--version']).status === 0;
const cases = [
  { language: 'shell', program: 'bash', code: 'echo "given=$GIVEN host=[$HOST_ONLY_SECRET] path=${PATH:+set}"' },
  // The preamble hides the usual module, not this one, which is why the environment itself has to be clean.
  { language: 'python', program: 'python3', code: "import posix\nenv = {k.decode(): v.decode() for k, v in posix.environ.items()}\nprint(f\"given={env['GIVEN']} host=[{env.get('HOST_ONLY_SECRET', '')}] path={'set' if env.get('PATH') else ''}\")" },
] as const;

describe('the environment of a child', () => {
  beforeEach(() => { vi.stubEnv('HOST_ONLY_SECRET', 'host-secret'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  // CI has both programs; a machine without one has nothing to start.
  it.skipIf(process.platform === 'win32').each(cases.filter(({ program }) => process.env.CI || has(program)))('of $language code holds none of the host\'s other variables', async ({ language, code }) => {
    const sandbox = new CodeSandbox();
    const result = await sandbox.execute({ language, code, config: { envVars: { GIVEN: 'yes' } } });
    expect(result.error).toBeUndefined();
    expect(result.output?.stdout).toBe('given=yes host=[] path=set');
    await sandbox.dispose();
  }, 20_000);
});
