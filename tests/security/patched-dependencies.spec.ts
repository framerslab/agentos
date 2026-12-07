/**
 * @fileoverview The dependency versions the lockfile resolves sit outside the vulnerable ranges of the advisories
 * that the root package.json's ranges and `pnpm.overrides` patch. Each row is an advisory's package, its GHSA id and
 * its vulnerable ranges as the GitHub Advisory Database states them (https://github.com/advisories). A lockfile change
 * that resolves a vulnerable version again (a new dependency, a dropped override, a parent that pins an old release)
 * fails here, naming the package, the version and the advisory.
 *
 * The published package's own ranges (`dependencies` and `optionalDependencies` in package.json) are checked too: their
 * lowest version is what an application installing this package can receive, so each starts at a patched release.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LOCKFILE = readFileSync(path.join(ROOT, 'pnpm-lock.yaml'), 'utf8');
const MANIFEST = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
};

/** [package, advisory, vulnerable ranges]: a range is comparators joined by commas, all of which must hold. */
const PATCHED_ADVISORIES: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ['@azure/msal-node', 'GHSA-xcx6-jx8p-x3h5', ['>= 5.0.0-beta.0, < 7.1.0']],
  ['@vitest/browser', 'GHSA-p458-7748-mcp3', ['>= 5.0.0-beta.6, < 5.0.5']],
  ['@vitest/ui', 'GHSA-p458-7748-mcp3', ['>= 5.0.0-beta.6, < 5.0.5']],
  ['@whiskeysockets/baileys', 'GHSA-qvv5-jq5g-4cgg', ['< 6.7.22', '>= 7.0.0-rc.1, < 7.0.0-rc12']],
  // 6.17.16 is a mis-numbered 2025 release that sorts above 6.7.22; npm marks it deprecated as affected by this advisory.
  ['@whiskeysockets/baileys', 'GHSA-qvv5-jq5g-4cgg (deprecated 6.17.16)', ['= 6.17.16']],
  ['basic-ftp', 'GHSA-5pm8-86m8-9m6r', ['<= 6.2.3']],
  ['cross-spawn', 'GHSA-ghv9-86vm-4v8m', ['< 6.0.7', '>= 7.0.0, < 7.1.0']],
  ['cross-spawn', 'GHSA-m6qr-m48x-3xhh', ['= 6.0.6', '>= 7.0.4, < 7.1.0']],
  ['cross-spawn', 'GHSA-w3gc-668g-rf8f', ['< 6.0.8', '>= 7.0.0, < 7.1.1']],
  ['fast-uri', 'GHSA-333x-w4r6-6crp', ['< 2.4.8', '>= 3.0.0, < 3.1.9', '>= 4.0.0, < 4.2.3']],
  ['fast-uri', 'GHSA-w74x-v6f9-j3xg', ['< 2.4.8', '>= 3.0.0, < 3.1.9', '>= 4.0.0, < 4.2.3']],
  ['fast-uri', 'GHSA-wjr9-j795-jxcr', ['>= 2.4.2, < 2.4.8', '>= 3.1.3, < 3.1.9', '>= 4.0.1, < 4.2.3']],
  ['fast-uri', 'GHSA-xhq7-xmqj-769h', ['< 2.4.8', '>= 3.0.0, < 3.1.9', '>= 4.0.0, < 4.2.3']],
  ['follow-redirects', 'GHSA-mrwp-f3q8-3g9p', ['>= 1.16.0, <= 1.16.1']],
  ['form-data', 'GHSA-fjxv-7rqg-78g4', ['< 2.5.4', '>= 3.0.0, < 3.0.4', '>= 4.0.0, < 4.0.4']],
  ['form-data', 'GHSA-hmw2-7cc7-3qxx', ['< 2.5.6', '>= 3.0.0, < 3.0.5', '>= 4.0.0, < 4.0.6']],
  ['glob', 'GHSA-qxr8-q827-836c', ['>= 13.0.5, <= 14.0.5']],
  ['handlebars', 'GHSA-8r5x-fm3f-whwj', ['>= 4.0.0, <= 4.7.9']],
  ['handlebars', 'GHSA-p8wg-vrv2-v86f', ['>= 3.0.0, <= 4.7.9']],
  ['handlebars', 'GHSA-xw65-4hp5-5hc7', ['>= 4.0.0, <= 4.7.9']],
  ['ip-address', 'GHSA-rxp7-6hxx-x8q5', ['<= 10.7.3']],
  ['minimatch', 'GHSA-3924-r96c-gp9w', ['>= 11.0.6, <= 11.0.9']],
  [
    'mongoose',
    'GHSA-25v4-hrwm-qj9f',
    [
      '< 6.13.13',
      '>= 7.0.0, < 7.8.14',
      '>= 8.0.0, < 8.24.10',
      '>= 9.0.0, < 9.12.2',
    ],
  ],
  [
    'mongoose',
    'GHSA-6972-9mcm-vhwj',
    [
      '< 6.13.12',
      '>= 7.0.0, < 7.8.13',
      '>= 8.0.0, < 8.24.7',
      '>= 9.0.0, < 9.11.4',
    ],
  ],
  [
    'mongoose',
    'GHSA-8332-j7wj-wjw4',
    [
      '< 6.13.12',
      '>= 7.0.0, < 7.8.13',
      '>= 8.0.0, < 8.24.7',
      '>= 9.0.0, < 9.11.4',
    ],
  ],
  [
    'mongoose',
    'GHSA-gg4r-jv3p-qx3c',
    [
      '>= 6.0.0, < 6.13.12',
      '>= 7.0.0, < 7.8.13',
      '>= 8.0.0, < 8.24.7',
      '>= 9.0.0, < 9.11.4',
    ],
  ],
  [
    'mongoose',
    'GHSA-wr5m-5jph-8m96',
    [
      '< 6.13.12',
      '>= 7.0.0, < 7.8.13',
      '>= 8.0.0, < 8.24.7',
      '>= 9.0.0, < 9.11.4',
    ],
  ],
  ['mongoose', 'GHSA-xfcm-rmv3-crmq', ['>= 8.5.0, < 8.24.10', '>= 9.0.0, < 9.12.2']],
  ['nodemailer', 'GHSA-85x2-q946-cp5h', ['>= 3.0.0, < 10.1.4']],
  ['nodemailer', 'GHSA-8c8m-p3m8-cjg8', ['>= 3.0.0, < 10.1.4']],
  ['nodemailer', 'GHSA-m943-m63m-w62w', ['>= 3.0.0, < 10.1.4']],
  ['qs', 'GHSA-6pq8-jhm2-2vcw', ['>= 6.7.0, <= 6.16.0']],
  ['qs', 'GHSA-6rw7-vpxm-498p', ['< 6.14.1']],
  ['qs', 'GHSA-q8mj-m7cp-5q26', ['>= 6.11.1, <= 6.15.1']],
  ['sharp', 'GHSA-f88m-g3jw-g9cj', ['< 0.35.0']],
  ['sharp', 'GHSA-rgj7-g3m4-5g8c', ['< 0.35.4']],
  ['sharp', 'GHSA-wq5f-xc86-pv6w', ['< 0.35.5']],
  // tar is in no lockfile path: onnxruntime-node 1.24 and later (under Transformers.js 4.x) unpack with adm-zip, and
  // bcrypt 6 installs prebuilt binaries without node-pre-gyp.
  ['tar', 'GHSA-25mm-r35j-6hgm', ['>= 7.5.22, < 8.0.0']],
  ['tar', 'GHSA-34x7-hfp2-rc4v', ['< 7.5.7']],
  ['tar', 'GHSA-3wwj-8j6r-q339', ['>= 7.5.5, < 8.0.0']],
  ['tar', 'GHSA-4pf9-5fpx-xmr6', ['>= 7.5.5, < 8.0.0']],
  ['tar', 'GHSA-6wwr-g865-f46r', ['>= 7.5.22, < 8.0.0']],
  ['tar', 'GHSA-72fp-85cc-g945', ['>= 7.5.22, < 8.0.0']],
  ['tar', 'GHSA-7c32-79xj-j3jp', ['< 8.0.2']],
  ['tar', 'GHSA-83g3-92jg-28cx', ['< 7.5.8']],
  ['tar', 'GHSA-8qq5-rm4j-mr97', ['<= 7.5.2']],
  ['tar', 'GHSA-9239-v992-p74f', ['< 8.0.0']],
  ['tar', 'GHSA-98v3-7xjr-fg83', ['>= 7.5.22, < 8.0.0']],
  ['tar', 'GHSA-9hmx-4f52-v64x', ['< 8.0.0']],
  ['tar', 'GHSA-9ppj-qmqm-q256', ['<= 7.5.10']],
  ['tar', 'GHSA-ffhw-4r4q-5cwv', ['< 8.0.0']],
  ['tar', 'GHSA-gvrf-jx37-rjv5', ['< 8.0.0']],
  ['tar', 'GHSA-hqgx-p3r3-2cfg', ['< 8.0.0']],
  ['tar', 'GHSA-jmj2-9c5q-vw73', ['>= 7.5.5, < 8.0.0']],
  ['tar', 'GHSA-mhqm-9wj8-w7r4', ['< 8.0.0']],
  ['tar', 'GHSA-mpg7-vg3p-wc3m', ['< 8.0.0']],
  ['tar', 'GHSA-p96f-8xj2-g85p', ['>= 7.0.0, < 8.0.0']],
  ['tar', 'GHSA-qffp-2rhf-9h96', ['<= 7.5.9']],
  ['tar', 'GHSA-qv2w-fc3h-pm27', ['< 8.0.0']],
  ['tar', 'GHSA-r6q2-hw4h-h46w', ['<= 7.5.3']],
  ['tar', 'GHSA-rgjp-p5j7-w36x', ['>= 7.5.0, < 8.0.0']],
  ['tar', 'GHSA-vmf3-w455-68vh', ['<= 7.5.15']],
  ['tar', 'GHSA-w8wr-v893-vjvp', ['<= 7.5.17']],
  ['tar', 'GHSA-wpwg-r92p-fjjh', ['< 8.0.0']],
  ['tar', 'GHSA-xm6h-2993-3ch9', ['< 8.0.0']],
  ['tough-cookie', 'GHSA-72xf-g2v4-qvf3', ['< 4.1.3']],
  ['undici', 'GHSA-2m5v-pch6-74hx', ['>= 4.0.0, < 6.29.1', '>= 7.0.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-4w7w-5xrc-9h26', ['>= 7.0.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-9fm3-97px-rjf6', ['>= 5.15.0, < 6.29.1', '>= 7.0.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-qrxm-fqhp-jwvm', ['>= 4.2.1, < 6.29.1', '>= 7.0.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-xjj6-f33q-929c', ['>= 6.23.0, < 6.29.1', '>= 7.18.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  [
    'vite',
    'GHSA-587h-7wmj-h5pm',
    [
      '<= 6.4.3',
      '>= 7.0.0, <= 7.3.6',
      '>= 8.0.0, <= 8.1.5',
      '>= 8.2.0, <= 8.2.3',
      '>= 8.3.0, <= 8.3.2',
    ],
  ],
  [
    'vite',
    'GHSA-698v-4r3x-3vcv',
    [
      '<= 6.4.3',
      '>= 7.0.0, <= 7.3.6',
      '>= 8.0.0, <= 8.1.5',
      '>= 8.2.0, <= 8.2.3',
      '>= 8.3.0, <= 8.3.2',
    ],
  ],
  [
    'vite',
    'GHSA-9jrq-w75r-8gcw',
    [
      '<= 6.4.3',
      '>= 7.0.0, <= 7.3.6',
      '>= 8.0.0, <= 8.1.5',
      '>= 8.2.0, <= 8.2.3',
      '>= 8.3.0, <= 8.3.2',
    ],
  ],
  [
    'vite',
    'GHSA-r825-w8mm-5pxw',
    [
      '<= 6.4.3',
      '>= 7.0.0, <= 7.3.6',
      '>= 8.0.0, <= 8.1.5',
      '>= 8.2.0, <= 8.2.3',
      '>= 8.3.0, <= 8.3.2',
    ],
  ],
  [
    'vite',
    'GHSA-rq7h-c2jc-7f22',
    [
      '<= 6.4.3',
      '>= 7.0.0, <= 7.3.6',
      '>= 8.0.0, <= 8.1.5',
      '>= 8.2.0, <= 8.2.3',
      '>= 8.3.0, <= 8.3.2',
    ],
  ],
  ['ws', 'GHSA-37g9-w4hg-h9qr', ['< 5.2.8', '>= 6.0.0, < 6.2.7', '>= 7.0.0, < 7.5.14', '>= 8.0.0, < 8.23.0']],
  [
    'ws',
    'GHSA-3h5v-q93c-6h6q',
    [
      '>= 2.1.0, < 5.2.4',
      '>= 6.0.0, < 6.2.3',
      '>= 7.0.0, < 7.5.10',
      '>= 8.0.0, < 8.17.1',
    ],
  ],
  [
    'ws',
    'GHSA-96hv-2xvq-fx4p',
    [
      '>= 1.1.0, < 5.2.5',
      '>= 6.0.0, < 6.2.4',
      '>= 7.0.0, < 7.5.11',
      '>= 8.0.0, < 8.21.0',
    ],
  ],
];

/**
 * The published dependencies and optional dependencies whose lowest allowed version must be patched, with the first
 * patched version. Transformers.js 3.8.1 depends on onnxruntime-node 1.21, which depends on tar 7, inside every tar
 * advisory above; every 4.x release depends on onnxruntime-node 1.24 or later, which has no tar dependency.
 */
const PUBLISHED_FLOORS: ReadonlyArray<readonly [string, string, string]> = [
  ['@huggingface/transformers', 'the tar advisories (through onnxruntime-node 1.21)', '4.0.0'],
  ['minimatch', 'GHSA-3924-r96c-gp9w', '11.0.10'],
  ['ws', 'GHSA-37g9-w4hg-h9qr', '8.23.0'],
  ['zod', 'GHSA-mrhx-c7xc-m3w5', '4.6.6'],
];

type Version = { main: [number, number, number]; pre: string };

function parseVersion(text: string): Version {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(text.trim());
  if (!match) throw new Error(`not a version: ${text}`);
  return { main: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? '' };
}

/**
 * Semver order (https://semver.org/#spec-item-11): the numbers first, then a prerelease sorts before its release, and
 * two prereleases compare identifier by identifier: numeric identifiers as numbers and below alphanumeric ones, the
 * rest in ASCII order, and a shorter list first when one is a prefix of the other.
 */
function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a.main[i] !== b.main[i]) return a.main[i] - b.main[i];
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  const left = a.pre.split('.');
  const right = b.pre.split('.');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] === right[i]) continue;
    const leftNumeric = /^\d+$/.test(left[i]);
    const rightNumeric = /^\d+$/.test(right[i]);
    if (leftNumeric && rightNumeric) return Number(left[i]) - Number(right[i]);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left[i] < right[i] ? -1 : 1;
  }
  return left.length - right.length;
}

function inRange(version: string, range: string): boolean {
  const v = parseVersion(version);
  return range.split(',').every((part) => {
    const match = /^\s*(<=|>=|<|>|=)\s*(\S+)\s*$/.exec(part);
    if (!match) throw new Error(`not a comparator: ${part}`);
    const order = compare(v, parseVersion(match[2]));
    switch (match[1]) {
      case '<':
        return order < 0;
      case '<=':
        return order <= 0;
      case '>':
        return order > 0;
      case '>=':
        return order >= 0;
      default:
        return order === 0;
    }
  });
}

/** Every version of a package that the lockfile resolves, from its `name@version:` keys. */
function resolvedVersions(name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const key = new RegExp(`^  '?${escaped}@(\\d+\\.\\d+\\.\\d+[^':\\s(]*)`, 'gm');
  return [...new Set([...LOCKFILE.matchAll(key)].map((match) => match[1]))];
}

/** The lowest version a caret, tilde or exact range admits; other range shapes are refused. */
function rangeFloor(range: string): string {
  const match = /^[\^~]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(range.trim());
  if (!match) throw new Error(`unsupported range: ${range}`);
  return match[1];
}

describe('version ranges', () => {
  it('reads comparators the way the advisory database writes them', () => {
    expect(inRange('1.16.1', '>= 1.16.0, <= 1.16.1')).toBe(true);
    expect(inRange('1.16.2', '>= 1.16.0, <= 1.16.1')).toBe(false);
    expect(inRange('5.0.0-beta.6', '>= 5.0.0-beta.0, < 5.0.5')).toBe(true);
    expect(inRange('5.0.5', '>= 5.0.0-beta.6, < 5.0.5')).toBe(false);
    expect(inRange('6.0.6', '= 6.0.6')).toBe(true);
    expect(inRange('0.34.5', '< 0.35.5')).toBe(true);
    expect(inRange('6.17.16', '< 6.7.22')).toBe(false);
    // Prerelease identifiers compare one by one, numeric ones as numbers: beta.10 follows beta.6.
    expect(inRange('5.0.0-beta.10', '>= 5.0.0-beta.6, < 5.0.5')).toBe(true);
    expect(inRange('5.0.0-beta.2', '>= 5.0.0-beta.6, < 5.0.5')).toBe(false);
    expect(inRange('7.0.0-rc.1', '>= 7.0.0-rc.1, < 7.0.0-rc12')).toBe(true);
    expect(inRange('7.0.0-alpha', '>= 7.0.0-alpha.1, < 7.0.1')).toBe(false);
  });

  it('finds scoped and unscoped packages among the lockfile keys', () => {
    expect(resolvedVersions('zod').length).toBeGreaterThan(0);
    expect(resolvedVersions('@vitest/browser').length).toBeGreaterThan(0);
  });

  it('reads a prerelease range floor', () => {
    expect(rangeFloor('^4.4.0-next.1')).toBe('4.4.0-next.1');
    expect(compare(parseVersion('4.4.0-next.1'), parseVersion('4.0.0'))).toBeGreaterThan(0);
  });
});

describe('patched dependencies', () => {
  it.each(PATCHED_ADVISORIES)('%s resolves no version that %s names', (name, advisory, ranges) => {
    const vulnerable = resolvedVersions(name).filter((version) => ranges.some((range) => inRange(version, range)));
    expect(vulnerable, `${name} ${vulnerable.join(', ')} is inside ${advisory}`).toEqual([]);
  });

  it.each(PUBLISHED_FLOORS)('the published %s range starts at a release patched for %s', (name, _advisory, patched) => {
    const range: string | undefined = MANIFEST.dependencies[name] ?? MANIFEST.optionalDependencies[name];
    expect(range, `package.json declares no ${name}`).toBeDefined();
    const floor = rangeFloor(range ?? '');
    expect(compare(parseVersion(floor), parseVersion(patched))).toBeGreaterThanOrEqual(0);
  });
});
