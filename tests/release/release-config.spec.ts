/**
 * The branch semantic-release publishes from. npm trusted publishing verifies
 * the SLSA v1 provenance predicate's `GITHUB_REF` URI against the workflow's
 * GitHub OIDC token `ref` claim (`refs/heads/master`). Overriding `GITHUB_REF`
 * to another branch causes npm to reject the publish with E422 (runs
 * 48249129211 and 48251360808 on 9 Dec 2026).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import releaseConfig from '../../release.config.js';

const WORKFLOW = readFileSync(
  fileURLToPath(new URL('../../.github/workflows/release.yml', import.meta.url)),
  'utf8',
);

describe('release.config.js branches', () => {
  it('releases from master', () => {
    expect(releaseConfig.branches).toEqual(['master']);
  });
});

describe('release workflow', () => {
  it('runs semantic-release without overriding GITHUB_REF so SLSA provenance matches the OIDC token', () => {
    expect(WORKFLOW).toContain('if pnpm exec semantic-release 2>&1 | tee "$output"; then');
    expect(WORKFLOW).not.toContain('GITHUB_REF=refs/heads/release');
    expect(WORKFLOW).not.toContain('RELEASE_BRANCH=release');
  });
});
