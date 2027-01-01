# GUARDS.md GitHub Action

> This is the first copy of the action, from 27 December 2026. Use `framerslab/guards.md@v1`.

Reusable zero-dependency composite GitHub Action that validates root and nested `GUARDS.md` 1.0 files, verifies monotonic tightening across subdirectories, and posts a structured JSON summary to the workflow Step Summary.

## Workflow example

```yaml
name: Policy Check
on: [pull_request]
jobs:
  guards:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with:
          node-version: '22'
      - uses: framerslab/guards.md@v1
        with:
          working-directory: '.'
```
