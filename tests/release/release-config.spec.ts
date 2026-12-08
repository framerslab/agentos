/**
 * The branch semantic-release publishes from. The Release workflow points the
 * `release` ref at the commit its suite tested and runs semantic-release with
 * RELEASE_BRANCH=release and GITHUB_REF=refs/heads/release; any other run
 * releases master. A mismatch between the two shows on a live run only as a
 * release that publishes nothing, as on 7 and 8 Dec 2026.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

const WORKFLOW = readFileSync(
  fileURLToPath(new URL('../../.github/workflows/release.yml', import.meta.url)),
  'utf8',
);

async function loadConfig(): Promise<{ branches: unknown[] }> {
  vi.resetModules();
  return (await import('../../release.config.js')).default as { branches: unknown[] };
}

describe('release.config.js branches', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('releases master when RELEASE_BRANCH is not set', async () => {
    vi.stubEnv('RELEASE_BRANCH', '');
    expect((await loadConfig()).branches).toEqual(['master']);
  });

  it('releases the branch RELEASE_BRANCH names', async () => {
    vi.stubEnv('RELEASE_BRANCH', 'release');
    expect((await loadConfig()).branches).toEqual(['release']);
  });
});

describe('release workflow', () => {
  it('runs semantic-release on the ref it points at the tested commit', () => {
    expect(WORKFLOW).toContain('"HEAD:refs/heads/release"');
    expect(WORKFLOW).toContain('GITHUB_REF=refs/heads/release RELEASE_BRANCH=release pnpm exec semantic-release');
  });

  it('moves the release ref forward only', () => {
    const pushes = WORKFLOW.split('\n').filter((line) => line.includes('refs/heads/release"'));
    expect(pushes.length).toBeGreaterThan(0);
    for (const line of pushes) {
      expect(line).not.toMatch(/--force|\s-f\s|\+HEAD:/);
    }
  });
});
