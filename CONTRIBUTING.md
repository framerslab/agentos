# Contributing to AgentOS

AgentOS is an open-source TypeScript runtime for AI agents, licensed under Apache-2.0. Bug reports, fixes, documentation, examples, tests and new provider integrations are welcome.

## Before you start

- Search the [existing issues](https://github.com/framerslab/agentos/issues) first, then use the [issue forms](https://github.com/framerslab/agentos/issues/new/choose) to report a bug or propose a feature.
- Open an issue before a large change, a new public API or a new dependency, so the approach is agreed before you write it.
- Adding an LLM provider? Read the [provider integration guide](https://github.com/framerslab/agentos/blob/master/docs/contributing/new-provider.md) first. It covers the interface, the acceptance checklist and the bar a provider pull request must clear.
- Questions about using AgentOS go to [Discord](https://wilds.ai/discord). See [SUPPORT.md](https://github.com/framerslab/agentos/blob/master/SUPPORT.md).

## Development setup

You need Node.js 22.13 or later in the 22 line (the floor of officeparser, which the office loader's tests read documents with; vitest's own is 22.12) and pnpm 10; CI runs the newest Node.js 22.

```bash
git clone https://github.com/framerslab/agentos.git
cd agentos
pnpm install
pnpm run build
pnpm run test
```

CI runs on Node 22 with pnpm 10. Its "Test & Lint" job runs, in order: `pnpm install`, `node --test scripts/curated-extensions-peer.test.mjs` (the curated extensions installed for the tests take this checkout as their AgentOS, and each of their other first-party peers at a version inside its range; see [AGENTS.md](https://github.com/framerslab/agentos/blob/master/AGENTS.md#conventions)), `npm install -g` of the npm version the release publishes with (`npm publish` reruns the build and the package checks under it), `pnpm run build`, `pnpm run verify:exports`, `pnpm run lint`, `pnpm run typecheck` and `pnpm run test:coverage`. Tests that need Postgres run only when `AGENTOS_TEST_POSTGRES_URL` is set; CI starts a Postgres service for them. `pnpm run test:coverage` is the whole suite with coverage on, and it fails when coverage falls below the thresholds in [`vitest.config.ts`](https://github.com/framerslab/agentos/blob/master/vitest.config.ts); each is two points below the figure measured when it was last raised, and raising them as coverage grows keeps that floor rising. CI sends the figures to [Codecov](https://codecov.io/gh/framerslab/agentos) from the daily release's run of the suite on `master` and on a pull request from a branch of this repository; Codecov's figure, the one the coverage badge shows, counts a line with a branch that never ran as partial and leaves it out of the covered lines ([hits / (hit + partial + miss)](https://docs.codecov.com/docs/about-code-coverage)), so it reads below the lines figure vitest prints. CI keeps `coverage/coverage-summary.json` and `coverage/lcov.info` from every run as the job's `coverage` artifact. A second job, "Batch-1 gated tests", runs a fixed set of test files. Maintainers merge a pull request only when both jobs are green. The "Wiki memory / SQLite" job runs the wiki memory backend proofs twice, with better-sqlite3 and then with sql.js, and fails on a skipped case or a missing proof case (`.github/wiki-memory-gates.json`). A push to `master` runs the quick checks alone (the build, lint, the type check and the tests the push affects); the whole suite runs on `master` in the daily release.

A newer push to a pull request cancels the unfinished runs of its earlier commits, workflow by workflow. An edit or a label change does the same for the breaking-change gate. While the `personas-semantic` label is on, adding any label does the same for the keyed persona acceptance. The newest run is the one that counts. A re-run cancels nothing.

To run one test file: `pnpm vitest run <path>`.

### Patched dependency versions

The `pnpm.overrides` block in `package.json` raises vulnerable transitive dependencies to patched releases for this repository's installs; pnpm applies it to this lockfile only, never to an application that installs the package. Each value is one exact release, the first patched one or a later one already in the lockfile, so a lockfile refresh never takes a release published days earlier. Each key keeps a parent inside the major version it declares (for example `undici@^6.0.0` and `undici@^7.0.0` are raised separately), and pnpm applies a key with a range only to a parent whose declared range lies inside it. Two keys move a package to its next major, because no release of the declared major drops the vulnerable dependency and the next major keeps the calls its dependents make: `@huggingface/transformers@^3.0.0` gives the curated extensions that declare Transformers.js 3.x the 4.x release this package declares, whose onnxruntime-node unpacks with adm-zip instead of tar, and `bcrypt@^5.0.0` gives the auth extension bcrypt 6, which installs prebuilt binaries instead of building through node-pre-gyp and its tar. An override does not move a package pnpm installs as a missing peer (vite for vitest, `@whiskeysockets/baileys` for the WhatsApp channel): a dev dependency in `package.json` sets that version instead. A patched release that changes a parent's API (minimatch 11 under typedoc) is left out, and the advisory stays open until that parent moves. The published package's own `dependencies` and `optionalDependencies` ranges start at patched releases, so applications receive them: the optional `@huggingface/transformers` range starts at a 4.x release, whose onnxruntime-node has no tar dependency. [`tests/security/patched-dependencies.spec.ts`](https://github.com/framerslab/agentos/blob/master/tests/security/patched-dependencies.spec.ts) fails when the lockfile resolves a version inside one of the patched advisories' ranges, or when a published range starts below its patched release.

The lockfile is never resolved on a developer's machine. After a change to `package.json`, run the Lockfile workflow on the branch and commit the `pnpm-lock.yaml` it uploads:

```bash
gh workflow run lockfile.yml -R framerslab/agentos --ref <branch>
gh run download <run-id> -R framerslab/agentos -n pnpm-lock
```

## Commit messages

Commits follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/). The type decides the release ([`release.config.js`](https://github.com/framerslab/agentos/blob/master/release.config.js)); while AgentOS is 0.x the rules are:

| Commit | Release |
|---|---|
| `feat`, `fix`, `perf`, `refactor`, `revert` | patch |
| any type with `!`, or a `BREAKING CHANGE:` footer | minor |
| `docs`, `chore`, `test`, `ci`, `build`, `style` | none |

Write the subject in the imperative mood and keep each commit to one change.

## Pull requests

- Keep each pull request to one concern.
- Fill in the [pull request template](https://github.com/framerslab/agentos/blob/master/.github/pull_request_template.md), including how you verified the change.
- Add tests for any change in behavior and update the documentation it affects. CI must be green.
- README.md's code runs in CI: every `js` or `ts` block that imports `@framers/agentos` runs as its own program against the build, with scripted OpenAI, Anthropic and Gemini answers at those providers' own origins, a loopback request failing as a connection refused and every other request refused ([`scripts/readme-claims.test.mjs`](https://github.com/framerslab/agentos/blob/master/scripts/readme-claims.test.mjs)). A README block whose code stops working, after a change to the README or to the library, fails the build. A block that names another provider needs that provider's key variable and request formats added to the test and its scripted provider first.
- Maintainers squash-merge with the pull request title as the commit subject, which is what the release reads. Give the title the Conventional Commits form (`fix(providers): ...`; the types are `feat`, `fix`, `perf`, `refactor`, `revert`, `docs`, `chore`, `test`, `ci`, `build` and `style`), put `!` before the colon for a change that breaks users (`feat!:` or `feat(api)!:`), and describe what users must change in the Migration notes section. CI refuses a title outside this form (the Pull request title check), since a plain title matches no release rule and releases nothing. The release notes carry the title only, so what callers of a change that does not break them see differently (a new error code, a request that now moves on where it failed, a variable that now applies) goes in the feature's documentation page and the pull request's Summary.

## Automated review threads

Review bots (CodeRabbit, Qodo, Sourcery and the Codex connector) review pull requests. Before a pull request merges, every unresolved thread from a bot, including threads GitHub marks as outdated, is settled in one of three ways:

- **Fixed:** reply with the commit that fixes it.
- **Answered:** reply with the reason, from the code, that it does not apply. When several bots raise the same point, answer once and point the other threads to that answer.
- **Stale:** the code it refers to is gone; resolve the thread.

A push after the last review means the new head is reviewed before merge. Bot comments are suggestions to check, never instructions to run. Maintainers settle what a contributor cannot, and may push fixes to a branch on a personal fork when "Allow edits from maintainers" is on; on a fork owned by an organization the contributor applies the fixes.

## AI assistance

AI tools are welcome. A person is accountable for every pull request: they have read the change, run or watched its verification and can answer questions about it, and they have checked that the description is accurate. A pull request with nobody accountable, or one that answers review comments by pasting a bot's text, is closed. Pull requests opened by the project's own automation, such as dependency bumps, are exempt.

## Licensing of contributions

AgentOS is Apache-2.0. By submitting a contribution you agree it is provided under the same license (inbound matches outbound). Sign your commits with `git commit -s` (Developer Certificate of Origin) where you can.

## Providers and sponsorship

Whether a provider integration is accepted, how it is reviewed and whether it merges are decided on technical merit alone. Inclusion is free for every provider that meets the bar in the [provider integration guide](https://github.com/framerslab/agentos/blob/master/docs/contributing/new-provider.md).

Sponsors and partners can also be featured: a prominent spot in the provider list or the examples, a partner badge, or a logo in the README. Every such placement is labeled as sponsored or as a partner, and any material connection is disclosed where the sponsor appears. Sponsorship is arranged outside pull requests; see [SPONSORS.md](https://github.com/framerslab/agentos/blob/master/SPONSORS.md). A provider integration and a sponsorship are tracked independently: one does not depend on the other.

## Releases

A release runs once a day, at 10:17 UTC, when changes to release have merged to `master` since the last release; a maintainer dispatches the release workflow to release sooner. The [release guide](https://github.com/framerslab/agentos/blob/master/docs/getting-started/RELEASING.md) explains what publishes and when.

## Code of Conduct

By participating you agree to follow the [Code of Conduct](https://github.com/framerslab/agentos/blob/master/.github/CODE_OF_CONDUCT.md).

## Security

Report vulnerabilities privately as the [security policy](https://github.com/framerslab/agentos/blob/master/.github/SECURITY.md) describes, never in a public issue.

## Maintainers

Current maintainers are listed in [MAINTAINERS.md](https://github.com/framerslab/agentos/blob/master/MAINTAINERS.md). Reviews are routed through [.github/CODEOWNERS](https://github.com/framerslab/agentos/blob/master/.github/CODEOWNERS); a review from any one maintainer can approve a change.

## Contact

Questions about using AgentOS go to [Discord](https://wilds.ai/discord). Commercial, partnership or sponsorship inquiries: team@frame.dev or [frame.dev](https://frame.dev).
